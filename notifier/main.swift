// Notificações do Taskspace no macOS.
//
// O `display notification` do AppleScript sai em nome do Script Editor (clicar abre o Script Editor), e o
// macOS recusa esse tipo de aviso vindo de outros apps. Este app pequeno usa a API de notificações atual:
// cada aviso leva o link (vscode://...) que, ao ser clicado, traz a janela certa do VS Code para a frente.
//
// Uso: taskspace-notifier <título> <subtítulo> <texto> [link]
// Sem argumentos: o macOS abriu o app por causa de um clique numa notificação (chega em didReceive).
import Cocoa
import UserNotifications

final class Notifier: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
  private var answered = false

  func applicationWillFinishLaunching(_ notification: Notification) {
    // precisa ser antes de terminar de abrir, para receber o clique que abriu o app
    UNUserNotificationCenter.current().delegate = self
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    let args = Array(CommandLine.arguments.dropFirst())
    guard args.count >= 3 else {
      quit(after: 10) // aberto por um clique: o didReceive chega logo
      return
    }
    post(title: args[0], subtitle: args[1], body: args[2], link: args.count > 3 ? args[3] : "")
  }

  private func post(title: String, subtitle: String, body: String, link: String) {
    let center = UNUserNotificationCenter.current()
    // Ninguém respondeu ao pedido de permissão: avisa do jeito antigo para não perder o aviso.
    DispatchQueue.main.asyncAfter(deadline: .now() + 60) {
      guard !self.answered else { return }
      self.answered = true
      self.fallback(title: title, subtitle: subtitle, body: body)
    }
    center.requestAuthorization(options: [.alert, .sound]) { granted, _ in
      DispatchQueue.main.async {
        guard !self.answered else { return }
        self.answered = true
        guard granted else {
          self.fallback(title: title, subtitle: subtitle, body: body) // permissão negada
          return
        }
        let content = UNMutableNotificationContent()
        content.title = title
        content.subtitle = subtitle
        content.body = body
        content.sound = .default
        if !link.isEmpty { content.userInfo = ["link": link] }
        let request = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
        center.add(request) { error in
          DispatchQueue.main.async {
            if error != nil { self.fallback(title: title, subtitle: subtitle, body: body) } else { self.quit(after: 2) }
          }
        }
      }
    }
  }

  /** Aviso pelo AppleScript (sai em nome do Script Editor, sem o clique levar à janela). */
  private func fallback(title: String, subtitle: String, body: String) {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
    p.arguments = [
      "-e", "on run argv",
      "-e", "display notification (item 3 of argv) with title (item 1 of argv) subtitle (item 2 of argv) sound name \"Glass\"",
      "-e", "end run",
      title, subtitle, body,
    ]
    try? p.run()
    p.waitUntilExit()
    quit(after: 0)
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    if let link = response.notification.request.content.userInfo["link"] as? String, let url = URL(string: link) {
      NSWorkspace.shared.open(url)
    }
    completionHandler()
    quit(after: 1)
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    completionHandler([.banner, .sound])
  }

  private func quit(after seconds: Double) {
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { NSApp.terminate(nil) }
  }
}

let app = NSApplication.shared
let notifier = Notifier()
app.delegate = notifier
app.setActivationPolicy(.accessory)
app.run()
