import CryptoKit
import Foundation
import Testing
@testable import DeskAuth

/// The vector was computed in Node with its own HMAC and Ed25519, from the same mnemonic the
/// Mera tests use. That script reproduces the trading key's vector too, so the two agree on SLIP-10.
@Suite("Solana key")
struct SolanaKeyTests {
    let prfOutput = Data((1...32).map(UInt8.init))

    @Test("the passkey derives one Solana key, on a branch no trading key uses")
    func derivesTheSolanaKey() throws {
        let key = try PasskeyAccounts.deriveSolanaKey(prfOutput: prfOutput)
        #expect(key.seed.hex == "096326868eff0df21141c22971071151d5baedb0b2dfbf8fe4df6dc303d4b696")
        #expect(key.publicKey.hex == "d90a492fa8102edbeb73f508d01aba9741ef8e55f42b45e6fa7cecf4b8e5457e")
        #expect(key.address == "FcEZuQMjmzXYjUQbuiVPjZJXkAoYYV6Xm41PcMJtguSV")
        for index in UInt32(0)..<4 {
            #expect(try PasskeyAccounts.deriveTradingKey(prfOutput: prfOutput, index: index).publicKey != key.publicKey)
        }
    }

    @Test("its signatures verify under its address")
    func signs() throws {
        let key = try PasskeyAccounts.deriveSolanaKey(prfOutput: prfOutput)
        let message = Data("a message to sign".utf8)
        let signature = try key.sign(message)
        let publicKey = try Curve25519.Signing.PublicKey(rawRepresentation: #require(Base58.decode(key.address)))
        #expect(signature.count == 64)
        #expect(publicKey.isValidSignature(signature, for: message))
        #expect(!publicKey.isValidSignature(signature, for: Data("another message".utf8)))
    }

    @Test("base58 keeps leading zeros and refuses characters outside the alphabet")
    func base58() {
        #expect(Base58.encode(Data([0, 0, 0xff, 0x01])) == "11LQY")
        #expect(Base58.decode("11LQY") == Data([0, 0, 0xff, 0x01]))
        #expect(Base58.encode(Data()) == "")
        #expect(Base58.encode(Data(repeating: 0, count: 32)) == String(repeating: "1", count: 32))
        #expect(Base58.decode("F8uV78sNWXBSWxJwcbp68nscHZfAP3mBN3HzMLXJk7Re")?.count == 32)
        #expect(Base58.decode("0OIl") == nil)
    }
}
