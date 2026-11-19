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

    public let bytes: Data
    public let signers: [String]
    /// The program each instruction calls, in order.
    public let programs: [String]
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
        var programs: [String] = []
        for _ in 0..<(try compact()) {
            // A program is always named in the message itself, never through a lookup table.
            let program = try byte()
            guard program < keysCount else { throw Failure.malformed }
            programs.append(key(program))
            try skip(try compact())
            try skip(try compact())
        }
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
    /// Jupiter Perps: opening and closing a position (a request its keeper then fills).
    public static let jupiterPerps = "PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu"
    public static let perps: Set<String> = [computeBudget, jupiterPerps]
    public static let tokenProgram = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
    public static let token2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
    public static let system = "11111111111111111111111111111111"
    public static let dflowRouter = "DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH"
    /// Buying and selling Solana tokens through Jupiter Ultra, by whichever of its routers
    /// (its own, DFlow's or its RFQ) quotes best. Memecoins move between Token and Token-2022.
    public static let tokenSwap: Set<String> = [computeBudget, associatedToken, tokenProgram, token2022, system, jupiterSwap, jupiterQuote, dflowRouter]
}
