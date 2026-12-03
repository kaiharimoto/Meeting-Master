"""The Google Drive relay: this server's API, reachable through a Drive folder.

For networks where the laptop cannot reach this machine at all (Tailscale
blocked at work), but both machines can reach Google Drive. See poller.py for
the shape of it and docs/ARCHITECTURE.md, "The Google Drive relay", for why.
"""
