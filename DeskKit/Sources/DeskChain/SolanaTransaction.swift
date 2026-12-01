import DeskAuth
import Foundation

/// A Solana transaction someone else built, read far enough to decide whether to sign it.
///
/// Serialized, it is a count of signature slots, that many 64-byte signatures, then the message.
/// The message names its signers first (the first is the fee payer), then lists instructions,
/// each naming the program it calls. Signing is one Ed25519 signature over the message bytes,
/// written into the signer's slot. web/api/_solana-tx.mjs is the tested reference for the layout.
public struct SolanaTransaction: Sendable, Equatable {
    public enum Failure: Error, Equatable, Sendable {
        case malformed
        case notAddressedToWallet
        case programNotAllowed(String)
    }

    /// One instruction: the program it calls, the accounts it names and its data. An account
    /// loaded through a lookup table is `nil`, since only the table knows what it is.
    public struct Instruction: Sendable, Equatable {
        public let program: String
        public let accounts: [String?]
        public let data: [UInt8]
    }

    public let bytes: Data
    public let signers: [String]
    /// The program each instruction calls, in order.
    public let programs: [String]
    public let instructions: [Instruction]
    private let slotsAt: Int
    private let messageAt: Int

    public var feePayer: String { signers[0] }
    public var message: Data { bytes.subdata(in: messageAt..<bytes.count) }

    public init(_ serialized: Data) throws {
        let tx = [UInt8](serialized)
        var at = 0

        func byte() throws -> Int {
            guard at < tx.count else { throw Failure.malformed }
            defer { at += 1 }
            return Int(tx[at])
        }
        /// Solana's compact-u16: seven bits a byte, low bits first.
        func compact() throws -> Int {
            var value = 0
            for shift in [0, 7, 14] {
                let next = try byte()
                value |= (next & 0x7f) << shift
                if next & 0x80 == 0 { return value }
            }
            throw Failure.malformed
        }
        func skip(_ count: Int) throws {
            guard count >= 0, at + count <= tx.count else { throw Failure.malformed }
            at += count
        }

        let slots = try compact()
        let slotsAt = at
        try skip(64 * slots)
        let messageAt = at

        guard at < tx.count else { throw Failure.malformed }
        let versioned = tx[at] & 0x80 != 0
        if versioned {
            guard tx[at] & 0x7f == 0 else { throw Failure.malformed }
            at += 1
        }
        let required = try byte()
        try skip(2)
        let keysCount = try compact()
        let keysAt = at
        try skip(32 * keysCount)
        guard required >= 1, required <= slots, required <= keysCount else { throw Failure.malformed }
        func key(_ index: Int) -> String {
            Base58.encode(Data(tx[(keysAt + 32 * index)..<(keysAt + 32 * (index + 1))]))
        }

        try skip(32)
        var instructions: [Instruction] = []
        for _ in 0..<(try compact()) {
            // A program is always named in the message itself, never through a lookup table.
            let program = try byte()
            guard program < keysCount else { throw Failure.malformed }
            var accounts: [String?] = []
            for _ in 0..<(try compact()) {
                let index = try byte()
                accounts.append(index < keysCount ? key(index) : nil)
            }
            let length = try compact()
            guard at + length <= tx.count else { throw Failure.malformed }
            instructions.append(Instruction(program: key(program), accounts: accounts, data: Array(tx[at..<(at + length)])))
            at += length
        }
        let programs = instructions.map(\.program)
        if versioned {
            for _ in 0..<(try compact()) {
                try skip(32)
                try skip(try compact())
                try skip(try compact())
            }
        }
        guard at == tx.count, !programs.isEmpty else { throw Failure.malformed }

        self.bytes = serialized
        self.signers = (0..<required).map(key)
        self.programs = programs
        self.instructions = instructions
        self.slotsAt = slotsAt
        self.messageAt = messageAt
    }

    /// The transaction's id once its fee payer has signed: the first signature.
    public var id: String {
        Base58.encode(bytes.subdata(in: slotsAt..<(slotsAt + 64)))
    }

    /// The transaction with `key`'s signature in its slot.
    ///
    /// Refused unless it asks for this wallet's signature and calls nothing outside `allowed`.
    /// The list is what stops a gateway slipping in a plain token transfer: that would have to
    /// call the token program, which no list here names. It narrows what can be signed; it does
    /// not prove where a swap's proceeds go.
    public func signed(by key: SolanaKey, allowing allowed: Set<String>) throws -> Data {
        guard let index = signers.firstIndex(of: key.address) else { throw Failure.notAddressedToWallet }
        if let stranger = programs.first(where: { !allowed.contains($0) }) {
            throw Failure.programNotAllowed(stranger)
        }
        var out = bytes
        let slot = slotsAt + 64 * index
        out.replaceSubrange(slot..<(slot + 64), with: try key.sign(message))
        return out
    }

    /// The transaction with `key`'s signature in its slot, when every instruction passes `rule`.
    ///
    /// For a transaction a list of programs can't hold: one that has to call the token
    /// program, which a list would open to any transfer. The rule reads each instruction's
    /// accounts and data, and names the program that must act for this wallet.
    public func signed(by key: SolanaKey, following rule: SolanaRule) throws -> Data {
        guard let index = signers.firstIndex(of: key.address), feePayer == key.address || !rule.walletPays else { throw Failure.notAddressedToWallet }
        if let stranger = instructions.first(where: { !rule.allows($0, key.address) }) {
            throw Failure.programNotAllowed(stranger.program)
        }
        guard instructions.contains(where: { $0.program == rule.needs && $0.accounts.contains(key.address) }) else { throw Failure.notAddressedToWallet }
        var out = bytes
        let slot = slotsAt + 64 * index
        out.replaceSubrange(slot..<(slot + 64), with: try key.sign(message))
        return out
    }
}

/// What a transaction may contain, instruction by instruction, for a wallet to sign it.
public struct SolanaRule: Sendable {
    /// The program that must act for the wallet, or the transaction isn't the trade at all.
    public let needs: String
    /// Whether the wallet must be the one paying the network fee.
    public let walletPays: Bool
    public let allows: @Sendable (SolanaTransaction.Instruction, _ wallet: String) -> Bool
}

/// The programs a Desk transaction on Solana may call, by what the transaction is for.
public enum SolanaPrograms {
    public static let computeBudget = "ComputeBudget111111111111111111111111111111"
    public static let associatedToken = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
    public static let jupiterSwap = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4"
    public static let jupiterQuote = "61DFfeTKM7trxYcPQCM78bJ794ddZprZpAwAnLiwTpYH"
    public static let jupiterPrediction = "3ZZuTbwC6aJbvteyVxXUS7gtFYdf7AuXeitx6VyvjvUp"

    /// Placing a bet (which swaps the deposit into JupUSD on the way in) and collecting one.
    public static let prediction: Set<String> = [computeBudget, associatedToken, jupiterSwap, jupiterPrediction]
    /// A swap filled by a market maker who also pays the network fee.
    public static let quotedSwap: Set<String> = [computeBudget, jupiterQuote]
    /// Relay's deposit program: USDC handed over here is paid out as AUSD on Monad.
    public static let relayDeposit = "99vQwtBwYtrqqD9YSXbdum3KBdxPAVxYTaQ3cfnJSrN2"
    /// Cashing out: winnings swapped to USDC through Jupiter, then Relay's deposit.
    public static let cashOut: Set<String> = [computeBudget, jupiterSwap, jupiterQuote, relayDeposit]
    public static let jupiterPerps = "PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu"
    /// Jupiter's price oracle, updated inside an instant trade.
    public static let jupiterOracle = "DoVEsk76QybCEHQGzkvYPWLQu9gzNoZZZt3TPiL597e"
    public static let signatureCheck = "Ed25519SigVerify111111111111111111111111111"

    /// Opening and closing a Jupiter perp, as web/api/_jupiter-perps.mjs holds one (tradeRefusal).
    ///
    /// Jupiter builds two shapes. A request, which its keeper fills later: the wallet alone
    /// signs and only Jupiter Perps runs. And an instant trade, for a wallet that can pay: its
    /// keeper and its own signer co-sign, its oracle is updated in the same transaction with a
    /// signature check, a long first makes the wallet's account for the coin, and a long on SOL
    /// closes a wrapped account after. The wallet's signature covers every instruction, so the
    /// token programs, which could move anything it holds, may do two things only: make an
    /// account the wallet pays for and owns, and close one back to the wallet.
    public static let perpTrade = SolanaRule(needs: jupiterPerps, walletPays: true) { instruction, wallet in
        switch instruction.program {
        case computeBudget, jupiterPerps, jupiterOracle:
            return true
        case signatureCheck:
            return instruction.accounts.isEmpty
        case associatedToken:
            // Create, or create if missing.
            return instruction.data.count <= 1 && (instruction.data.first ?? 0) <= 1
                && instruction.accounts.count > 2 && instruction.accounts[0] == wallet && instruction.accounts[2] == wallet
        case tokenProgram:
            // CloseAccount, with what was in it going back to the wallet.
            return instruction.data == [9] && instruction.accounts.count > 2 && instruction.accounts[1] == wallet && instruction.accounts[2] == wallet
        default:
            return false
        }
    }
    public static let tokenProgram = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
    public static let token2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
    public static let system = "11111111111111111111111111111111"
    public static let dflowRouter = "DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH"
    /// Buying and selling Solana tokens through Jupiter Ultra, by whichever of its routers
    /// (its own, DFlow's or its RFQ) quotes best. Memecoins move between Token and Token-2022.
    public static let tokenSwap: Set<String> = [computeBudget, associatedToken, tokenProgram, token2022, system, jupiterSwap, jupiterQuote, dflowRouter]
    /// Funding a Solana Auto-Copy wallet: its USDC account made if missing, then USDC moved in.
    public static let copyFunding: Set<String> = [associatedToken, tokenProgram]

    public static let phoenix = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih"
    /// Phoenix's converter between USDC and the dollars a Phoenix account holds.
    public static let phoenixEmber = "EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy"
    /// The only account a withdrawal may let spend the wallet's Phoenix dollars.
    public static let phoenixEmberAuthority = "6ur7v6AXNpnHeEb6xuk7PyezvZ1i5GrgYyWZkNCpzbRz"
    /// Phoenix's builder-code program, which carries Desk's fee on a routed order.
    public static let phoenixFlight = "F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W"

    /// Every Phoenix step, as web/api/_phoenix.mjs holds one (phoenixRefusal): opening the
    /// account, moving USDC in or out, and an isolated order. The token programs may only make
    /// an account the wallet pays for and owns, and let Ember's authority spend the wallet's
    /// Phoenix dollars when they're withdrawn.
    public static let phoenixStep = SolanaRule(needs: phoenix, walletPays: true) { instruction, wallet in
        switch instruction.program {
        case computeBudget, phoenix, phoenixEmber, phoenixFlight:
            return true
        case associatedToken:
            return instruction.data.count <= 1 && (instruction.data.first ?? 0) <= 1
                && instruction.accounts.count > 2 && instruction.accounts[0] == wallet && instruction.accounts[2] == wallet
        case tokenProgram:
            // Approve, for Ember's authority, on the wallet's own say.
            return instruction.data.count == 9 && instruction.data.first == 4
                && instruction.accounts.count > 2 && instruction.accounts[1] == phoenixEmberAuthority && instruction.accounts[2] == wallet
        default:
            return false
        }
    }
}
