import CryptoKit
import DeskAuth
import Foundation
import Testing
@testable import DeskChain

/// The vectors are Desk's first three Solana transactions as they landed on mainnet: a bet on
/// Jupiter's prediction market, the claim of its payout, and the swap that bought the wallet its
/// first SOL. The signers and programs beside each are what Solana's own RPC reports for it.
/// The fourth, "cash", never landed: it is Relay's deposit as Desk's API compiles it (a legacy
/// message, unsigned), which Solana simulated successfully.
@Suite("Solana transactions")
struct SolanaTransactionTests {
    struct Vector: Decodable {
        let id: String
        let base64: String
        let signers: [String]
        let programs: [String]
    }

    static let wallet = "F8uV78sNWXBSWxJwcbp68nscHZfAP3mBN3HzMLXJk7Re"
    let vectors: [String: Vector]
    let key: SolanaKey

    init() throws {
        let url = try #require(Bundle.module.url(forResource: "SolanaTransactions", withExtension: "json"))
        vectors = try JSONDecoder().decode([String: Vector].self, from: Data(contentsOf: url))
        key = try PasskeyAccounts.deriveSolanaKey(prfOutput: Data((1...32).map(UInt8.init)))
    }

    func bytes(_ name: String) throws -> Data {
        let vector = try #require(vectors[name])
        return try #require(Data(base64Encoded: vector.base64))
    }

    /// The same transaction as the test key would be asked to sign it: its address in the
    /// wallet's place and its signature slot empty. Other signers' slots are left as they landed.
    func addressedToTestKey(_ name: String) throws -> Data {
        var tx = try bytes(name)
        let wallet = try #require(Base58.decode(Self.wallet))
        let index = try #require(SolanaTransaction(tx).signers.firstIndex(of: Self.wallet))
        let found = try #require(tx.range(of: wallet))
        tx.replaceSubrange(found, with: key.publicKey)
        tx.replaceSubrange((1 + 64 * index)..<(1 + 64 * (index + 1)), with: Data(count: 64))
        return tx
    }

    @Test("reads the signers, programs and id Solana reports", arguments: ["bet", "claim", "fuel", "cash"])
    func reads(name: String) throws {
        let vector = try #require(vectors[name])
        let tx = try SolanaTransaction(try bytes(name))
        #expect(tx.signers == vector.signers)
        #expect(tx.programs == vector.programs)
        #expect(tx.feePayer == vector.signers[0])
        #expect(tx.id == vector.id)
    }

    @Test("signs its own slot and leaves the other signer's alone")
    func signsItsSlot() throws {
        let unsigned = try addressedToTestKey("fuel")
        let before = try SolanaTransaction(unsigned)
        #expect(before.signers[1] == key.address)

        let signed = try before.signed(by: key, allowing: SolanaPrograms.quotedSwap)
        let publicKey = try Curve25519.Signing.PublicKey(rawRepresentation: key.publicKey)
        #expect(signed.count == unsigned.count)
        #expect(publicKey.isValidSignature(signed.subdata(in: 65..<129), for: before.message))
        #expect(signed.subdata(in: 0..<65) == unsigned.subdata(in: 0..<65))
        #expect(signed.subdata(in: 129..<signed.count) == unsigned.subdata(in: 129..<unsigned.count))
    }

    @Test("a bet and a claim pass the prediction list")
    func predictionTransactionsPass() throws {
        for name in ["bet", "claim"] {
            let tx = try SolanaTransaction(try addressedToTestKey(name))
            #expect(throws: Never.self) { try tx.signed(by: key, allowing: SolanaPrograms.prediction) }
        }
    }

    @Test("a cash-out's deposit passes the cash-out list and no other")
    func cashOutPasses() throws {
        let tx = try SolanaTransaction(try addressedToTestKey("cash"))
        #expect(tx.programs == [SolanaPrograms.relayDeposit])
        let signed = try tx.signed(by: key, allowing: SolanaPrograms.cashOut)
        let publicKey = try Curve25519.Signing.PublicKey(rawRepresentation: key.publicKey)
        #expect(publicKey.isValidSignature(signed.subdata(in: 1..<65), for: tx.message))
        #expect(throws: SolanaTransaction.Failure.programNotAllowed(SolanaPrograms.relayDeposit)) {
            try tx.signed(by: key, allowing: SolanaPrograms.prediction)
        }
    }

    @Test("refuses a transaction that isn't addressed to this wallet")
    func refusesAnotherWallets() throws {
        let tx = try SolanaTransaction(try bytes("claim"))
        #expect(throws: SolanaTransaction.Failure.notAddressedToWallet) {
            try tx.signed(by: key, allowing: SolanaPrograms.prediction)
        }
    }

    @Test("refuses a program outside the list, naming it")
    func refusesAStrangeProgram() throws {
        let swap = try SolanaTransaction(try addressedToTestKey("fuel"))
        #expect(throws: SolanaTransaction.Failure.programNotAllowed(SolanaPrograms.jupiterQuote)) {
            try swap.signed(by: key, allowing: SolanaPrograms.prediction)
        }
        let bet = try SolanaTransaction(try addressedToTestKey("bet"))
        #expect(throws: SolanaTransaction.Failure.programNotAllowed(SolanaPrograms.associatedToken)) {
            try bet.signed(by: key, allowing: SolanaPrograms.quotedSwap)
        }
    }

    struct PerpShapes: Decodable {
        let owner: String
        let accepted: [String: String]
        let refused: [String: String]
    }

    /// The shapes are the ones web/test/web-bets.test.mjs builds, addressed to the test key, and
    /// the server's own rule was run on each as the file was written: a request, an instant
    /// short, an instant long, a long on SOL; and eight a wallet must never sign.
    @Test("a perp is signed in every shape Jupiter builds one, and nothing else is")
    func perpTrades() throws {
        let url = try #require(Bundle.module.url(forResource: "SolanaPerpShapes", withExtension: "json"))
        let shapes = try JSONDecoder().decode(PerpShapes.self, from: Data(contentsOf: url))
        #expect(shapes.owner == key.address)
        #expect(shapes.accepted.count == 4)
        #expect(shapes.refused.count == 8)
        for (name, base64) in shapes.accepted {
            let tx = try SolanaTransaction(try #require(Data(base64Encoded: base64)))
            let signed = try tx.signed(by: key, following: SolanaPrograms.perpTrade)
            let index = try #require(tx.signers.firstIndex(of: key.address))
            let signature = signed.subdata(in: (1 + 64 * index)..<(1 + 64 * (index + 1)))
            #expect(try Curve25519.Signing.PublicKey(rawRepresentation: key.publicKey).isValidSignature(signature, for: tx.message), "\(name) isn't signed in the wallet's slot")
        }
        for (name, base64) in shapes.refused {
            let tx = try SolanaTransaction(try #require(Data(base64Encoded: base64)))
            #expect(throws: SolanaTransaction.Failure.self, "\(name) was signed") { try tx.signed(by: key, following: SolanaPrograms.perpTrade) }
        }
        // Someone else's trade, and a bet, are not this wallet's perp.
        let bet = try SolanaTransaction(try addressedToTestKey("bet"))
        #expect(throws: SolanaTransaction.Failure.self) { try bet.signed(by: key, following: SolanaPrograms.perpTrade) }
    }

    @Test("refuses bytes that aren't a whole transaction")
    func refusesMalformed() throws {
        let whole = try bytes("claim")
        #expect(throws: SolanaTransaction.Failure.malformed) { try SolanaTransaction(Data()) }
        #expect(throws: SolanaTransaction.Failure.malformed) { try SolanaTransaction(whole.dropLast()) }
        #expect(throws: SolanaTransaction.Failure.malformed) { try SolanaTransaction(whole + Data([0])) }
        #expect(throws: SolanaTransaction.Failure.malformed) { try SolanaTransaction(whole.prefix(80)) }
    }
}
