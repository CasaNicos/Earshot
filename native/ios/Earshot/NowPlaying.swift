import MediaPlayer

/// Lock screen, Control Centre, headset and steering-wheel buttons.
/// Play / pause works the microphone: open mic = unmute / mute, push-to-talk = talk / stop.
final class NowPlaying {
    static let shared = NowPlaying()

    func start() {
        let c = MPRemoteCommandCenter.shared()
        c.togglePlayPauseCommand.addTarget { _ in Engine.shared.send("mediaKey"); return .success }
        c.playCommand.addTarget { _ in Engine.shared.send("unmute"); return .success }
        c.pauseCommand.addTarget { _ in Engine.shared.send("mute"); return .success }
        c.stopCommand.addTarget { _ in Engine.shared.send("leave"); return .success }
        let unused: [MPRemoteCommand] = [c.nextTrackCommand, c.previousTrackCommand, c.skipForwardCommand, c.skipBackwardCommand, c.changePlaybackPositionCommand]
        for command in unused { command.isEnabled = false }
        NotificationCenter.default.addObserver(forName: .earshotStateChanged, object: nil, queue: .main) { [weak self] _ in self?.update() }
        update()
    }

    private func update() {
        let s = Engine.shared.state
        let center = MPNowPlayingInfoCenter.default()
        guard s.live else {
            center.nowPlayingInfo = nil
            center.playbackState = .stopped
            return
        }
        let people = s.count == 1 ? "1 driver in earshot" : "\(s.count) drivers in earshot"
        center.nowPlayingInfo = [
            MPMediaItemPropertyTitle: s.label,
            MPMediaItemPropertyArtist: s.muted ? "Mic muted · \(people)" : "Mic live · \(people)",
            MPMediaItemPropertyAlbumTitle: "Earshot",
            MPNowPlayingInfoPropertyIsLiveStream: true,
            MPNowPlayingInfoPropertyPlaybackRate: s.muted ? 0.0 : 1.0,
        ]
        center.playbackState = s.muted ? .paused : .playing
    }
}
