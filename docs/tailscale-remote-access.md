# Use Mingle from your phone

Mingle runs on your computer. Your phone opens the same workspace in a browser, including live conversations, approvals and prompts. Provider processes and workspace files stay on the computer.

1. Install Tailscale on your computer and phone. Sign in with the same Tailscale user on both devices.
2. Enable MagicDNS and HTTPS certificates in your tailnet. Your tailnet’s access policy must allow your phone to reach the host on TCP 8443.
3. On the computer, open **Settings → Remote access → Enable Tailscale access**. Copy the HTTPS link and open it on your phone.
4. On iPhone, tap **Share → Add to Home Screen** in Safari. On Android, open Chrome’s menu and choose **Add to Home screen** or **Install app**.

Keep the computer awake, connected to Tailscale, and running Mingle. Use **Turn off remote access** on the computer to disconnect remote browsers. After you enable access, Mingle restores it at startup for the same Tailscale account. Your home-screen link stays the same as long as the computer keeps its Tailscale hostname. If your computer waits at a sign-in screen after reboot, Mingle starts after desktop sign-in.

## If setup fails

- **Tailscale not found:** Install a current Tailscale client and make sure its CLI is on the desktop app’s PATH.
- **Serve permissions or certificates:** Verify that your desktop user can manage Serve and that HTTPS is enabled in the tailnet. On Linux, the Tailscale operator setting can grant this access to a non-root desktop user.
- **Port already in use:** Mingle uses Tailscale HTTPS port 8443. Review existing routes with `tailscale serve status`.
- **Access denied from the phone:** Check that both devices use the same personal Tailscale login and that the phone is connected to the tailnet. Tagged devices have no personal identity header.
- **Source checkout:** Build the web app before starting the runtime. The packaged desktop app includes it.

See [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) for HTTPS, access rules and identity headers, and the [Serve CLI reference](https://tailscale.com/docs/reference/tailscale-cli/serve) for host permissions.
