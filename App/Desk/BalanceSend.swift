import DeskChain
import Foundation

/// Sending from the balance on Solana (web/api/_pay.mjs): to a Solana address as a USDC
/// transfer, to an EVM chain through Relay. Each step the server builds is checked here before
/// it is signed, and all of them are signed in one Face ID.
enum BalanceSend {
    static let usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"

    struct Step: Decodable {
        let step: String
        let transaction: String
        let request: String?
        let id: String?
        let sends: Double?
        let arrives: Double?
    }
    private struct Sent: Decodable { let signature: String }
    private struct Status: Decodable { let status: String }

    enum Outcome: Equatable {
        /// A Solana transfer, final once Solana took it.
        case transferred(signature: String)
        /// A Relay send, followed until it lands on the other chain.
        case relayed(signature: String, request: String, filled: Bool)
    }

    /// A transfer is exactly two instructions: the recipient's USDC account made if missing
    /// (the account program only makes the one that belongs to `recipient`), then `raw` USDC
    /// moved into that account by the wallet. Anything else is refused.
    static func checkTransfer(_ transaction: SolanaTransaction, wallet: String, recipient: String, raw: UInt64) -> Bool {
        guard transaction.instructions.count == 2, transaction.signers == [wallet] else { return false }
        let open = transaction.instructions[0], move = transaction.instructions[1]
        guard open.program == SolanaPrograms.associatedToken, open.data == [1], open.accounts.count == 6,
              open.accounts[0] == wallet, open.accounts[2] == recipient, open.accounts[3] == usdc else { return false }
        guard move.program == SolanaPrograms.tokenProgram, move.data.count == 10, move.data[0] == 12, move.data[9] == 6,
              move.accounts.count == 4, move.accounts[1] == usdc, move.accounts[2] == open.accounts[1], move.accounts[3] == wallet else { return false }
        let amount = move.data[1..<9].enumerated().reduce(UInt64(0)) { $0 | UInt64($1.element) << (8 * UInt64($1.offset)) }
        return amount == raw
    }

    /// A Relay send is its single deposit instruction, signed by the wallet alone.
    static func checkRelay(_ transaction: SolanaTransaction, wallet: String) -> Bool {
        transaction.programs == [SolanaPrograms.relayDeposit] && transaction.signers == [wallet]
    }

    /// Sends `usd` to `recipient` on `chainID` from the balance, in one Face ID.
    @MainActor
    static func send(usd: Double, to recipient: String, chainID: UInt64, model: AppModel,
                     progress: @escaping @MainActor @Sendable (String) -> Void) async throws -> Outcome {
        let raw = UInt64((usd * 1_000_000).rounded(.down))
        let amount = Double(raw) / 1_000_000
        try await AppModel.confirmSend(String(format: "Send $%.2f", amount))
        return try await model.withSolana { solana in
            let owner = solana.address
            // Winnings are swapped to USDC first, at most once, then the send itself.
            for _ in 0..<2 {
                let step: Step = try await call("bet-pay", ["owner": owner, "to": recipient, "chainId": chainID, "amount": amount])
                let transaction = try PredictionsAccount.read(step.transaction)
                switch step.step {
                case "swap":
                    await progress("Getting your money ready…")
                    let signed = try transaction.signed(by: solana, allowing: SolanaPrograms.quotedSwap)
                    try await BetsAPI.sendFuel(signed, request: step.request ?? "")
                    try? await Task.sleep(for: .seconds(3))
                case "transfer":
                    guard checkTransfer(transaction, wallet: owner, recipient: recipient, raw: raw) else { throw BetsAPI.Failure(sentence: "This send didn't check out. Nothing was signed.", reason: "mismatch") }
                    await progress("Sending…")
                    let signed = try transaction.signed(by: solana, allowing: SolanaPrograms.copyFunding)
                    let sent: Sent = try await call("bet-pay-send", ["transaction": signed.base64EncodedString()])
                    return .transferred(signature: sent.signature)
                case "relay":
                    guard checkRelay(transaction, wallet: owner), let request = step.id else { throw BetsAPI.Failure(sentence: "This send didn't check out. Nothing was signed.", reason: "mismatch") }
                    await progress("Sending…")
                    let signed = try transaction.signed(by: solana, allowing: [SolanaPrograms.relayDeposit])
                    let sent: Sent = try await call("bet-pay-send", ["transaction": signed.base64EncodedString()])
                    return .relayed(signature: sent.signature, request: request, filled: false)
                default:
                    throw BetsAPI.Failure(sentence: "This send didn't check out. Nothing was signed.", reason: "mismatch")
                }
            }
            throw BetsAPI.Failure(sentence: "Your money wasn't ready in time. Try again in a moment.", reason: "slow")
        }
    }

    /// Whether a Relay send has landed: true once filled, false while it's on its way.
    static func landed(_ request: String) async throws -> Bool {
        var components = URLComponents(url: SolanaPerpsAPI.base, resolvingAgainstBaseURL: false)!
        components.queryItems = [.init(name: "view", value: "bet-cash-status"), .init(name: "id", value: request)]
        let (data, _) = try await URLSession.shared.data(from: components.url!)
        let status = try JSONDecoder().decode(Status.self, from: data).status
        if status == "failed" { throw BetsAPI.Failure(sentence: "Relay couldn't deliver it, so the money came back to your balance.", reason: "refunded") }
        return status == "filled"
    }

    private static func call<Body: Decodable>(_ view: String, _ post: [String: Any]) async throws -> Body {
        var components = URLComponents(url: SolanaPerpsAPI.base, resolvingAgainstBaseURL: false)!
        components.queryItems = [.init(name: "view", value: view)]
        var request = URLRequest(url: components.url!, timeoutInterval: 40)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: post)
        guard let (data, response) = try? await URLSession.shared.data(for: request), let status = (response as? HTTPURLResponse)?.statusCode else {
            throw BetsAPI.Failure(sentence: "Desk couldn't be reached. Check the connection and try again.", reason: nil)
        }
        guard status == 200 else {
            let said = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            throw BetsAPI.Failure(sentence: said?["error"] as? String ?? "This couldn't be sent just now. Your balance hasn't moved.", reason: said?["reason"] as? String)
        }
        return try JSONDecoder().decode(Body.self, from: data)
    }
}
