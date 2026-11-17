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

    @Test("refuses bytes that aren't a whole transaction")
    func refusesMalformed() throws {
        let whole = try bytes("claim")
        #expect(throws: SolanaTransaction.Failure.malformed) { try SolanaTransaction(Data()) }
        #expect(throws: SolanaTransaction.Failure.malformed) { try SolanaTransaction(whole.dropLast()) }
        #expect(throws: SolanaTransaction.Failure.malformed) { try SolanaTransaction(whole + Data([0])) }
        #expect(throws: SolanaTransaction.Failure.malformed) { try SolanaTransaction(whole.prefix(80)) }
    }
}
