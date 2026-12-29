import AppKit
import SwiftUI
// MARK: shape

/// Flat top flush with the screen edge, small concave "shoulders" at the top
/// corners (so it reads as part of the notch) and rounded bottom corners.
struct IslandShape: Shape {
    var shoulder: CGFloat
    var bottom: CGFloat
    var animatableData: AnimatablePair<CGFloat, CGFloat> {
        get { AnimatablePair(shoulder, bottom) }
        set { shoulder = newValue.first; bottom = newValue.second }
    }

    func path(in r: CGRect) -> Path {
        let s = min(shoulder, r.width / 4), b = min(bottom, r.height / 2, (r.width - 2 * s) / 2)
        var p = Path()
        p.move(to: CGPoint(x: r.minX, y: r.minY))
        p.addLine(to: CGPoint(x: r.maxX, y: r.minY))
        p.addQuadCurve(to: CGPoint(x: r.maxX - s, y: r.minY + s), control: CGPoint(x: r.maxX - s, y: r.minY))
        p.addLine(to: CGPoint(x: r.maxX - s, y: r.maxY - b))
        p.addQuadCurve(to: CGPoint(x: r.maxX - s - b, y: r.maxY), control: CGPoint(x: r.maxX - s, y: r.maxY))
        p.addLine(to: CGPoint(x: r.minX + s + b, y: r.maxY))
        p.addQuadCurve(to: CGPoint(x: r.minX + s, y: r.maxY - b), control: CGPoint(x: r.minX + s, y: r.maxY))
        p.addLine(to: CGPoint(x: r.minX + s, y: r.minY + s))
        p.addQuadCurve(to: CGPoint(x: r.minX, y: r.minY), control: CGPoint(x: r.minX + s, y: r.minY))
        p.closeSubpath()
        return p
    }
}


struct IslandView: View {
    @Bindable var model: MeetingDisplay
    let notch: CGSize
    let collapsedWidth: CGFloat
    let expandedSize: CGSize
    @Environment(\.accessibilityReduceMotion) var reduceMotion

    var body: some View {
        let open = model.expanded
        let shape = IslandShape(shoulder: open ? 14 : 8, bottom: open ? 32 : 12)
        VStack(spacing: 9) {
            HStack(spacing: 7) {
                AudioPulse(model: model)
                if open {
                    Text(model.connected && model.listening ? "Listening" : "Waiting").lineLimit(1)
                }
                Spacer(minLength: notch.width + 6)
                Elapsed(start: model.start)
                if open {
                    Button("Collapse", systemImage: "chevron.down") { model.fold() }
                        .labelStyle(.iconOnly).buttonStyle(.plain).help("Collapse")
                }
            }
            .font(.system(size: open ? 14 : 11, weight: .medium))
            .frame(height: notch.height).padding(.horizontal, open ? 36 : 20)
            .contentShape(Rectangle())
            .onTapGesture { if !open { model.reveal(seconds: 12) } }
            if open {
                expandedContent
                    .padding(.horizontal, 34).padding(.bottom, 15)
                    .transition(.opacity)
            }
        }
        .frame(width: open ? expandedSize.width : collapsedWidth, height: open ? expandedSize.height : notch.height, alignment: .top)
        .background(DisplayMaterial(shape: shape, solid: !open))
        .contentShape(shape)
        .onHover { inside in
            if inside && model.folded { model.folded = false }
            model.hover = inside
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .animation(reduceMotion ? nil : .spring(duration: 0.34, bounce: 0.12), value: open)
        .environment(\.colorScheme, .dark)
    }

    private var expandedContent: some View {
        VStack(spacing: 10) {
            Picker("Content", selection: $model.islandTab) {
                Text("Answer").tag(0)
                Text("Transcript").tag(1)
                Text("Notes").tag(2)
            }
            .labelsHidden().pickerStyle(.segmented).controlSize(.large)
            .frame(maxWidth: 345).padding(.horizontal, 5)
            .glassEffect(.clear, in: Capsule())
            DisplayStatus(model: model)
            Group {
                switch model.islandTab {
                case 1: LiveTranscript(model: model)
                case 2: CallNotes(model: model)
                default:
                    ScrollView {
                        AnswerBody(model: model, fontSize: 21)
                    }.scrollBounceBehavior(.basedOnSize)
                }
            }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            Divider()
            HStack(spacing: 10) {
                CopyAnswer(model: model).modifier(IslandControl())
                PinButton(model: model).modifier(IslandControl())
                Spacer()
                ModeMenu(model: model)
                Button {
                    model.fold()
                    model.switchMode(.full)
                } label: {
                    Label("Open panel", systemImage: "arrow.up.right.and.arrow.down.left")
                        .font(.system(size: 15, weight: .semibold)).padding(.horizontal, 15)
                }.modifier(IslandControl())
            }.buttonStyle(.plain).foregroundStyle(.white)
        }
    }
}

private struct IslandControl: ViewModifier {
    func body(content: Content) -> some View {
        content
            .font(.system(size: 16, weight: .medium))
            .frame(minWidth: 36, minHeight: 36)
            .background(Capsule().fill(.white.opacity(0.14)).glassEffect(.clear.interactive(), in: Capsule()))
            .overlay(Capsule().stroke(.white.opacity(0.38), lineWidth: 0.8).allowsHitTesting(false))
    }
}
