import SafariServices
import SwiftRs
import Tauri
import UIKit
import WebKit

class OpenArgs: Decodable {
  let url: String
}

class InAppBrowserPlugin: Plugin {
  @objc public func open(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(OpenArgs.self)
    guard let url = URL(string: args.url),
      let scheme = url.scheme?.lowercased(),
      scheme == "http" || scheme == "https"
    else {
      invoke.reject("only http and https pages can be opened")
      return
    }
    DispatchQueue.main.async {
      guard let root = self.manager.viewController else {
        invoke.reject("no view controller to present from")
        return
      }
      // Present from the top-most controller: another sheet may be up.
      var presenter: UIViewController = root
      while let next = presenter.presentedViewController {
        presenter = next
      }
      let config = SFSafariViewController.Configuration()
      config.entersReaderIfAvailable = false
      config.barCollapsingEnabled = true
      let safari = SFSafariViewController(url: url, configuration: config)
      safari.dismissButtonStyle = .done
      safari.modalPresentationStyle = .pageSheet
      presenter.present(safari, animated: true)
      invoke.resolve()
    }
  }
}

@_cdecl("init_plugin_in_app_browser")
func initPlugin() -> Plugin {
  return InAppBrowserPlugin()
}
