import ActivityKit
import Foundation

@objc(T3HubActivityBridge)
final class HubActivityBridge: NSObject {
  @objc static func active(_ id: NSString) -> NSNumber {
    NSNumber(value: Activity<LiveActivityAttributes>.activities.contains {
      $0.id == id as String && $0.content.state.name == "HubCallActivity" && $0.activityState == .active
    })
  }

  @objc static func publish(_ message: NSDictionary) {
    guard let id = message["id"] as? String,
          let activity = Activity<LiveActivityAttributes>.activities.first(where: {
            $0.id == id && $0.content.state.name == "HubCallActivity"
          }) else { return }
    let props = message["props"] as? String
    Task {
      if let props {
        let state = LiveActivityAttributes.ContentState(name: "HubCallActivity", props: props)
        await activity.update(ActivityContent(state: state, staleDate: nil))
      } else {
        await activity.end(nil, dismissalPolicy: .immediate)
      }
    }
  }
}
