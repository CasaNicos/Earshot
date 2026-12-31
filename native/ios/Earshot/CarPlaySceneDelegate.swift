import CarPlay

/// CarPlay, as an audio app: a list of rooms, then the Now Playing screen where
/// play / pause is the microphone. Needs the CarPlay audio entitlement from Apple.
final class CarPlaySceneDelegate: UIResponder, CPTemplateApplicationSceneDelegate {
    private var interface: CPInterfaceController?
    private var list: CPListTemplate?
    private var observer: NSObjectProtocol?

    func templateApplicationScene(_ templateApplicationScene: CPTemplateApplicationScene, didConnect interfaceController: CPInterfaceController) {
        interface = interfaceController
        Engine.shared.start()
        let template = CPListTemplate(title: "Earshot", sections: [CPListSection(items: rooms())])
        list = template
        interfaceController.setRootTemplate(template, animated: false, completion: nil)

        let playing = CPNowPlayingTemplate.shared
        playing.isUpNextButtonEnabled = false
        playing.isAlbumArtistButtonEnabled = false
        var buttons: [CPNowPlayingButton] = []
        if let again = UIImage(systemName: "gobackward.15") {
            buttons.append(CPNowPlayingImageButton(image: again) { _ in Engine.shared.send("sayAgain") })
        }
        if let who = UIImage(systemName: "person.2.wave.2") {
            buttons.append(CPNowPlayingImageButton(image: who) { _ in Engine.shared.send("whoAround") })
        }
        if let leave = UIImage(systemName: "xmark.circle") {
            buttons.append(CPNowPlayingImageButton(image: leave) { [weak self] _ in
                Engine.shared.send("leave")
                self?.interface?.popToRootTemplate(animated: true, completion: nil)
            })
        }
        playing.updateNowPlayingButtons(buttons)

        observer = NotificationCenter.default.addObserver(forName: .earshotStateChanged, object: nil, queue: .main) { [weak self] _ in
            guard let self, let list = self.list else { return }
            list.updateSections([CPListSection(items: self.rooms())])
        }
    }

    func templateApplicationScene(_ templateApplicationScene: CPTemplateApplicationScene, didDisconnectInterfaceController interfaceController: CPInterfaceController) {
        if let observer { NotificationCenter.default.removeObserver(observer) }
        observer = nil
        interface = nil
        list = nil
    }

    private func rooms() -> [CPListItem] {
        let s = Engine.shared.state
        guard s.ready else {
            return [CPListItem(text: "Open Earshot on your phone", detailText: "Finish setting up your driver card there first.")]
        }
        var items: [CPListItem] = []
        items.append(room("Everyone Nearby", detail: "Drivers around you", arg: ["mode": "everyone"], playing: s.live && s.mode == "everyone"))
        for ch in s.channels {
            items.append(room(ch.name, detail: "Channel", arg: ["mode": "channel", "channel": ch.key], playing: s.live && s.mode == "channel" && s.channel == ch.key))
        }
        if s.convoyCode.count >= 3 {
            items.append(room("Convoy \(s.convoyCode)", detail: "Your group", arg: ["mode": "convoy", "code": s.convoyCode], playing: s.live && s.mode == "convoy"))
        }
        return items
    }

    private func room(_ title: String, detail: String, arg: [String: Any], playing: Bool) -> CPListItem {
        let item = CPListItem(text: title, detailText: detail)
        item.isPlaying = playing
        item.handler = { [weak self] _, done in
            Engine.shared.send("join", arg)
            self?.interface?.pushTemplate(CPNowPlayingTemplate.shared, animated: true, completion: nil)
            done()
        }
        return item
    }
}
