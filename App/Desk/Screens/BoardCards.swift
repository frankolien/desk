import DeskUI
import SwiftUI

/// A team's crest, or its short name on its colour where there is no crest.
struct BoardTeamBadge: View {
    let team: BoardTeam
    var size: CGFloat = 52

    var body: some View {
        RemoteImage(url: team.logoURL) {
            RoundedRectangle(cornerRadius: size * 0.2, style: .continuous)
                .fill(team.tint)
                .overlay(
                    Text(team.short)
                        .font(.system(size: size * 0.3, weight: .heavy, design: .rounded))
                        .foregroundStyle(.white.opacity(0.92))
                        .minimumScaleFactor(0.6)
                        .lineLimit(1)
                        .padding(.horizontal, 4)
                )
        }
        .frame(width: size, height: size)
        // Some leagues' crests are square tiles: rounded like the ones drawn here.
        .clipShape(RoundedRectangle(cornerRadius: size * 0.2, style: .continuous))
    }
}

/// The button for one thing to bet on, as the app draws every action: Liquid Glass, with the
/// side's own colour in its label.
struct BoardOptionButton: View {
    let option: BoardOption
    var height: CGFloat = 44
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Text(option.label).lineLimit(1)
                // The price is never the part that gives way: "100¢" broke onto two lines.
                Text(PredictionFormat.cents(option.price))
                    .monospacedDigit()
                    .contentTransition(.numericText())
                    .lineLimit(1)
                    .layoutPriority(1)
            }
            .minimumScaleFactor(0.7)
            .padding(.horizontal, 8)
            .animation(.snappy(duration: 0.2), value: option.price)
        }
        .deskGlassAction(tint: option.ink, height: height)
        // A side priced as decided is still shown, but there is nothing left to bet on.
        .disabled(option.isDecided)
        .accessibilityLabel("\(option.name), \(PredictionFormat.cents(option.price))")
    }
}

/// "Live" with its dot, for a game being played now.
struct BoardLiveLabel: View {
    @State private var dim = false

    var body: some View {
        HStack(spacing: 5) {
            Circle()
                .fill(DeskColor.fall.color)
                .frame(width: 7, height: 7)
                .opacity(dim ? 0.35 : 1)
                .animation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true), value: dim)
            Text("Live")
                .font(.system(size: 13, weight: .semibold, design: .rounded))
                .foregroundStyle(DeskColor.fall.color)
        }
        .onAppear { dim = true }
        .accessibilityElement(children: .combine)
    }
}

/// Two teams either side of the score, or of the time the game starts.
struct BoardScoreboard: View {
    let event: BoardEvent
    var badge: CGFloat = 52

    var body: some View {
        if event.teams.count == 2 {
            HStack(alignment: .center, spacing: 6) {
                side(event.teams[0])
                middle.frame(minWidth: 84)
                side(event.teams[1])
            }
        }
    }

    private func side(_ team: BoardTeam) -> some View {
        VStack(spacing: 8) {
            BoardTeamBadge(team: team, size: badge)
            Text(team.name)
                .font(.system(size: 14, weight: .medium, design: .rounded))
                .foregroundStyle(DeskColor.nightText.color)
                .lineLimit(1)
                .minimumScaleFactor(0.75)
        }
        .frame(maxWidth: .infinity)
    }

    @ViewBuilder private var middle: some View {
        if let score = event.score, let home = score.home, let away = score.away {
            VStack(spacing: 4) {
                HStack(spacing: 6) {
                    Text("\(home)").foregroundStyle(home >= away ? DeskColor.nightText.color : DeskColor.nightMuted.color)
                    Text("-").foregroundStyle(DeskColor.nightMuted.color)
                    Text("\(away)").foregroundStyle(away >= home ? DeskColor.nightText.color : DeskColor.nightMuted.color)
                }
                .font(.system(size: 28, weight: .bold, design: .rounded).monospacedDigit())
                .contentTransition(.numericText())
                if !score.stage.isEmpty {
                    Text(score.ended ? "Full time" : score.stage)
                        .font(.system(size: 12, weight: .semibold, design: .rounded).monospacedDigit())
                        .foregroundStyle(score.ended ? DeskColor.nightMuted.color : DeskColor.fall.color)
                }
            }
        } else if let score = event.score, !score.text.isEmpty {
            // A score that isn't two numbers (tennis sets): as it was sent.
            VStack(spacing: 4) {
                Text(score.text)
                    .font(.system(size: 15, weight: .bold, design: .rounded).monospacedDigit())
                    .foregroundStyle(DeskColor.nightText.color)
                    .multilineTextAlignment(.center)
                    .lineLimit(2)
                    .minimumScaleFactor(0.7)
                if !score.stage.isEmpty {
                    Text(score.stage).font(.system(size: 12, weight: .semibold, design: .rounded)).foregroundStyle(DeskColor.fall.color)
                }
            }
        } else {
            Text("vs")
                .font(.system(size: 15, weight: .semibold, design: .rounded))
                .foregroundStyle(DeskColor.nightMuted.color)
        }
    }
}

/// A match on the board: who is playing, the score, and the result as buttons.
struct BoardGameCard: View {
    let event: BoardEvent
    let open: () -> Void
    let pick: (BoardOption) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Button(action: open) {
                VStack(alignment: .leading, spacing: 16) {
                    HStack(spacing: 12) {
                        PredictionImage(url: event.imageURL, size: 40)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(event.title)
                                .font(.system(size: 16, weight: .semibold, design: .rounded))
                                .foregroundStyle(DeskColor.nightText.color)
                                .lineLimit(1)
                                .minimumScaleFactor(0.8)
                            if event.live { BoardLiveLabel() }
                        }
                        Spacer(minLength: 0)
                    }
                    BoardScoreboard(event: event)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            HStack(spacing: 8) {
                ForEach(event.options) { option in BoardOptionButton(option: option) { pick(option) } }
            }

            Button(action: open) {
                HStack {
                    Text("\(PredictionFormat.volume(event.volume)) Vol")
                    Spacer(minLength: 4)
                    if let timing = event.timing() { Text(timing) }
                }
                .font(.system(size: 13, weight: .medium, design: .rounded).monospacedDigit())
                .foregroundStyle(DeskColor.nightMuted.color)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .padding(16)
        .boardCard()
    }
}

/// A question on the board: its likeliest answers, each with its chance and a Yes to buy.
struct BoardQuestionCard: View {
    let event: BoardEvent
    let open: () -> Void
    let pick: (BoardOption) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Button(action: open) {
                HStack(spacing: 12) {
                    PredictionImage(url: event.imageURL, size: 40)
                    Text(event.title)
                        .font(.system(size: 16, weight: .semibold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            VStack(spacing: 8) {
                ForEach(event.options.prefix(3)) { option in
                    BoardAnswerRow(option: option, single: event.options.count == 1) { pick($0) }
                }
            }

            Button(action: open) {
                HStack {
                    Text("\(PredictionFormat.volume(event.volume)) Vol")
                    Spacer(minLength: 4)
                    if let timing = event.timing() { Text(timing) }
                }
                .font(.system(size: 13, weight: .medium, design: .rounded).monospacedDigit())
                .foregroundStyle(DeskColor.nightMuted.color)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .padding(16)
        .boardCard()
    }
}

/// One answer: its name, the chance its price puts on it, and Yes and No to buy.
struct BoardAnswerRow: View {
    let option: BoardOption
    var single = false
    /// Called with the option to buy: the answer itself for Yes, its other side for No.
    let pick: (BoardOption) -> Void

    var body: some View {
        HStack(spacing: 8) {
            if !single {
                Text(option.label)
                    .font(.system(size: 15, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightText.color)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                Spacer(minLength: 4)
                Text("\(Int((option.price * 100).rounded()))%")
                    .font(.system(size: 15, weight: .bold, design: .rounded).monospacedDigit())
                    .foregroundStyle(DeskColor.nightText.color)
                    .contentTransition(.numericText())
            }
            side(0, tint: DeskColor.rise.color)
            side(1, tint: DeskColor.fall.color)
        }
    }

    @ViewBuilder private func side(_ index: Int, tint: Color) -> some View {
        if option.pair.indices.contains(index) {
            let one = option.pair[index]
            Button {
                UISelectionFeedbackGenerator().selectionChanged()
                pick(index == option.side ? option : option.other)
            } label: {
                HStack(spacing: 5) {
                    Text(one.label).lineLimit(1)
                    Text(PredictionFormat.cents(one.price)).monospacedDigit().contentTransition(.numericText()).lineLimit(1).layoutPriority(1)
                }
                .font(.system(size: 13, weight: .bold, design: .rounded))
                .minimumScaleFactor(0.7)
                .frame(maxWidth: single ? .infinity : nil)
                .frame(width: single ? nil : 56)
            }
            .deskGlassPill(tint: tint)
        }
    }
}

extension BoardOption {
    /// The same market's other side, to open the ticket on it.
    var other: BoardOption {
        let index = side == 0 ? 1 : 0
        let one = pair.indices.contains(index) ? pair[index] : Side(label: "No", price: max(0, 1 - price))
        return BoardOption(label: one.label, name: name, price: one.price, color: nil, team: nil, market: market, side: index, token: nil, pair: pair)
    }
}

extension View {
    /// The board's card: a quiet panel a little lighter than the page.
    func boardCard(radius: CGFloat = 24) -> some View {
        background(Color.white.opacity(0.055), in: RoundedRectangle(cornerRadius: radius, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: radius, style: .continuous).stroke(Color.white.opacity(0.06), lineWidth: 0.5))
    }
}

/// The categories by a day's trading, each with whether it moved up or down the order.
struct BoardTopCategories: View {
    let ranks: [BoardRank]
    let open: (BoardRank?) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Button { open(nil) } label: {
                HStack(spacing: 6) {
                    Text("Top categories")
                        .font(.system(size: 15, weight: .semibold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(DeskColor.nightMuted.color)
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            VStack(spacing: 12) {
                ForEach(ranks.prefix(4)) { rank in
                    Button { open(rank) } label: {
                        HStack(spacing: 12) {
                            VStack(spacing: 2) {
                                if rank.move > 0 { Image(systemName: "arrowtriangle.up.fill").font(.system(size: 7)).foregroundStyle(DeskColor.rise.color) }
                                Text("\(rank.rank)")
                                    .font(.system(size: 14, weight: .bold, design: .rounded).monospacedDigit())
                                    .foregroundStyle(DeskColor.nightText.color)
                                if rank.move < 0 { Image(systemName: "arrowtriangle.down.fill").font(.system(size: 7)).foregroundStyle(DeskColor.fall.color) }
                            }
                            .frame(width: 16)
                            PredictionImage(url: rank.imageURL, size: 44)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(rank.name)
                                    .font(.system(size: 16, weight: .semibold, design: .rounded))
                                    .foregroundStyle(DeskColor.nightText.color)
                                Text("\(PredictionFormat.volume(rank.volume24h)) volume")
                                    .font(.system(size: 13, weight: .medium, design: .rounded).monospacedDigit())
                                    .foregroundStyle(DeskColor.nightMuted.color)
                            }
                            Spacer(minLength: 4)
                            Image(systemName: "chevron.right")
                                .font(.system(size: 12, weight: .bold))
                                .foregroundStyle(DeskColor.nightMuted.color)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .padding(16)
        .boardCard()
    }
}

/// The board's categories as the Market tab's shelf offers them.
enum BoardShelf: String, CaseIterable, Hashable {
    case all = "All", sports = "Sports", crypto = "Crypto", politics = "Politics", economics = "Economics"
    case culture = "Culture", tech = "Tech", esports = "Esports", finance = "Finance"
    var filter: BoardFilter { BoardFilter(category: rawValue.lowercased()) }
}

/// The board opened as a sheet, already narrowed.
struct BoardEntry: Identifiable {
    let filter: BoardFilter
    let id = UUID()
}

/// An event in the Market tab's strip: what it is, whether it's being played, and its prices.
struct BoardHotCard: View {
    let event: BoardEvent

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                PredictionImage(url: event.imageURL, size: 34)
                VStack(alignment: .leading, spacing: 2) {
                    Text(event.title)
                        .font(.system(size: 14, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                        .lineLimit(event.live ? 1 : 2)
                        .multilineTextAlignment(.leading)
                    if event.live {
                        HStack(spacing: 6) {
                            BoardLiveLabel()
                            if let score = event.score, !score.text.isEmpty {
                                Text([score.text, score.stage].filter { !$0.isEmpty }.joined(separator: " · "))
                                    .font(.system(size: 12, weight: .semibold, design: .rounded).monospacedDigit())
                                    .foregroundStyle(DeskColor.nightMuted.color)
                                    .lineLimit(1)
                            }
                        }
                    }
                }
                Spacer(minLength: 0)
            }
            Spacer(minLength: 0)
            HStack(spacing: 6) {
                ForEach(event.options.prefix(event.isGame ? 3 : 2)) { option in
                    HStack(spacing: 4) {
                        Text(option.label).lineLimit(1)
                        Text(PredictionFormat.cents(option.price)).monospacedDigit().contentTransition(.numericText()).lineLimit(1).layoutPriority(1)
                    }
                    .font(.system(size: 12, weight: .bold, design: .rounded))
                    .minimumScaleFactor(0.7)
                    .foregroundStyle(option.ink)
                    .padding(.horizontal, 8)
                    .frame(maxWidth: .infinity)
                    .frame(height: 30)
                    .background(Color.white.opacity(0.08), in: Capsule())
                }
            }
        }
        .padding(12)
        .frame(width: 262, height: 108)
        .boardCard(radius: 22)
        .contentShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
    }
}
