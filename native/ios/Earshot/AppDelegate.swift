import CarPlay
import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        // One engine for the whole app: the phone screen and CarPlay both drive it.
        Engine.shared.start()
        NowPlaying.shared.start()
        return true
    }

    func application(_ application: UIApplication, configurationForConnecting connectingSceneSession: UISceneSession, options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let name = connectingSceneSession.role == .carTemplateApplication ? "CarPlay" : "Phone"
        return UISceneConfiguration(name: name, sessionRole: connectingSceneSession.role)
    }
}
