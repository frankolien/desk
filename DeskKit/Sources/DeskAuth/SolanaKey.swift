import CryptoKit
import Foundation

/// The Ed25519 key that holds a user's dollars on Solana. It can move money, so it is treated
/// like the wallet key: derived from the passkey for one scope and never stored.
public struct SolanaKey: Sendable {
    public let seed: SecureBytes
    public let publicKey: Data

    public var address: String { Base58.encode(publicKey) }

    public init(seed: SecureBytes) throws {
        self.seed = seed
        self.publicKey = try seed.withUnsafeBytes { bytes in
            guard let key = try? Curve25519.Signing.PrivateKey(rawRepresentation: Data(bytes)) else {
                throw PasskeyAccounts.Failure.ed25519DerivationFailed
            }
            return key.publicKey.rawRepresentation
        }
    }

    public func sign(_ message: Data) throws -> Data {
        try seed.withUnsafeBytes { bytes in
            guard let key = try? Curve25519.Signing.PrivateKey(rawRepresentation: Data(bytes)),
                  let signature = try? key.signature(for: message), signature.count == 64
            else { throw PasskeyAccounts.Failure.ed25519DerivationFailed }
            return signature
        }
    }
}

extension PasskeyAccounts {
    /// m/44'/501'/0'/1'. Every trading key ends in 0', so no key Perpl has ever been given, and
    /// no key a copy session keeps in memory, is the one that holds money on Solana.
    public static func deriveSolanaKey(prfOutput: Data) throws -> SolanaKey {
        guard prfOutput.count == 32 else { throw Failure.prfOutputMustBe32Bytes(prfOutput.count) }
        var seed = BIP39.seed(mnemonic: try BIP39.mnemonic(entropy: prfOutput))
        defer { seed.resetBytes(in: 0..<seed.count) }

        var ed25519Seed = SLIP10.ed25519Seed(seed: seed, path: [44, 501, 0, 1])
        defer { ed25519Seed.resetBytes(in: 0..<ed25519Seed.count) }
        return try SolanaKey(seed: SecureBytes(ed25519Seed))
    }
}
