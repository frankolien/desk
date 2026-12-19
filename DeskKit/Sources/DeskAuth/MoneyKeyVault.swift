import Foundation
import Security

/// The wallet and Solana keys, kept after sign-in so trades and bets never ask for Face ID
/// again (asked for on 17 Dec 2026: an active trader can't answer a prompt per trade).
/// This device only, readable only while it's unlocked, and never synced or backed up. Signing
/// out or locking from the app forgets them; sending money out still asks (`LocalAuth`).
public enum MoneyKeyVault {
    private static let service = "trade.desk.money-keys"

    @discardableResult
    public static func keep(wallet: WalletKey, solana: SolanaKey) -> Bool {
        var data = Data()
        wallet.privateKey.withUnsafeBytes { data.append(contentsOf: $0) }
        solana.seed.withUnsafeBytes { data.append(contentsOf: $0) }
        defer { data.resetBytes(in: 0..<data.count) }
        let account = account(wallet.address)
        SecItemDelete(query(account) as CFDictionary)
        var item = query(account)
        item[kSecValueData as String] = data
        item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
    }

    /// The keys kept for `address`, when the device is unlocked and they belong to it.
    public static func load(address: EthereumAddress) -> (wallet: WalletKey, solana: SolanaKey)? {
        var request = query(account(address))
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        guard SecItemCopyMatching(request as CFDictionary, &result) == errSecSuccess,
              var data = result as? Data, data.count == 64 else { return nil }
        defer { data.resetBytes(in: 0..<data.count) }
        guard let wallet = try? WalletKey(privateKey: SecureBytes(data.prefix(32))),
              wallet.address == address,
              let solana = try? SolanaKey(seed: SecureBytes(data.suffix(32)))
        else { forget(address: address); return nil }
        return (wallet, solana)
    }

    public static func forget(address: EthereumAddress) {
        SecItemDelete(query(account(address)) as CFDictionary)
    }

    private static func account(_ address: EthereumAddress) -> String { address.checksummed.lowercased() }

    private static func query(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service,
         kSecAttrAccount as String: account,
         kSecAttrSynchronizable as String: false,
         kSecUseDataProtectionKeychain as String: true]
    }
}
