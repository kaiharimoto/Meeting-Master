# Google Drive relay — setup

For networks where the laptop cannot reach the home PC at all (Tailscale blocked
at work), but both computers can reach Google Drive. The laptop leaves the
recording in a **Notation** folder in your Drive; the home PC picks it up,
transcribes it, writes the notes, and the laptop tells you when they are ready.

You set this up once. It takes about fifteen minutes, most of it in Google's
Cloud console.

> **Before you use it with patient information.** Recordings and notes pass
> through Google Drive on their way. If your meetings include protected health
> information, use a Google Workspace account covered by your organisation's
> Business Associate Agreement with Google, not a personal Gmail account, and
> check with your compliance office first. A personal account is fine for
> trying it out with a test recording.

## What you need

- One Google account that **both** computers will sign in with.
- The home PC running Notation's server, with its dashboard open at
  `http://127.0.0.1:8080/setup` (on the home PC itself).
- The laptop with Notation installed.

## 1. Make a Google Cloud project (once)

All of this is at <https://console.cloud.google.com>, signed in with that
account. Google moves these pages around now and then; the names below are
the ones it used when this was written.

1. **Create a project.** Use the project picker at the top → *New project*.
   Name it `Notation relay` → *Create*, then make sure it is selected.
2. **Turn on the Drive API.** *APIs & Services* → *Library*. Search for
   **Google Drive API** → *Enable*.
3. **Describe the app.** Go to *Google Auth Platform* (it may be under *APIs &
   Services* → *OAuth consent screen*) → *Get started*.
   - App name `Notation`. Use your own address for the support and contact
     email.
   - **Audience: External.** If the account is a Google Workspace one and the
     page offers **Internal**, choose that instead; then skip step 4.
4. **Publish it.** *Audience* → *Publish app* → confirm, so the status says
   **In production**.
   *Why this matters:* while it says *Testing*, Google signs both computers
   out of Drive **every seven days**. The relay would stop each week, with a
   message telling you to connect again.
   Notation asks only for its own files in your Drive and your email address.
   Google does not ask for a review of an app that asks for that little.
5. **Make the client file.** *Clients* → *Create client*.
   - Application type: **Desktop app**. Not *Web application*: Notation
     refuses that type, because it cannot sign in from a computer.
   - Name it `Notation` → *Create*.
   - **Download JSON.** This file is the client file the next steps ask for.
     Keep it; you will load the same file on both computers.

## 2. Connect the home PC

On the home PC, open `http://127.0.0.1:8080/setup` and find the **Google Drive
relay** card.

1. Under *Client file*, choose the JSON file → *Save client file*.
2. *Connect Google Drive* → sign in with the account → allow.
3. The card now says the relay is running and names the account.

## 3. Connect the laptop

In Notation on the laptop: **Settings** → *Reach the home server*.

1. *Load Google client file…* → choose the **same** JSON file.
2. *Connect Google Drive* → your browser opens → sign in with the **same**
   account → allow. The browser says you can close the tab.
3. Leave *Reach the home server* on **Automatically**. The laptop goes
   directly when it can (at home), and through Drive when it cannot (at
   work).

**It has to be the same client file and the same account on both computers.**
Notation can only see the files it made itself in that one Drive. With a
different file or a different account, each computer sees an empty folder.
The laptop then waits for a home PC that never answers.

## 4. Check it

At home, set *Reach the home server* to **Through Google Drive only** for a
moment:

1. The server status should say **Online via Google Drive**.
2. Record a few seconds and upload it.
3. The meeting says it is waiting for the home PC to collect it. Within a
   minute it moves on to transcribing.
4. When the notes are ready, a notification appears if Notation is not in
   front.

Set it back to **Automatically** afterwards.

## Using it

- **Upload as usual.** Through Drive the upload finishes as soon as the
  recording is in Drive. You can close the laptop. The home PC collects it
  the next time it checks, every half minute while it is awake, or when it
  wakes.
- **The AI runs straight away.** Through Drive there may be nobody at the
  laptop to check the names first and click *Start AI*. So the home PC writes
  the notes in one go. You can still fix the names afterwards and run *Start
  AI* again.
- **The notification** comes when the notes are ready, if Notation is open
  but not the window in front. If Notation was closed, nothing pops up. The
  meeting picks up where it was the next time you open Notation. Open the
  meeting to adjust the notes.
- **Nothing piles up in your Drive.** Each request, recording and answer is
  deleted as soon as it is read. Anything never collected is cleared after an
  hour. The one exception is the short note that tells the laptop which job
  its recording became; that is kept for 30 days, in case the laptop stays
  shut.
- **Don't move or delete files in the Notation folder by hand.** A file that
  is half-read when it disappears just gets an error, and you send it again.

## When something is wrong

| What you see | What it means | What to do |
| --- | --- | --- |
| "The home PC has never checked Drive" | The home PC is not connected to Drive, or it uses a different client file or account. | Do step 2 on the home PC, with the same file and account as the laptop. |
| "It last checked Drive … — it may be asleep or off" | The home PC is asleep, off, or its server is not running. | Wake it. The recording waits safely in Drive for up to a week. |
| "Google signed this laptop out of Drive … In production" | The consent screen is still in *Testing* (it happens every 7 days), or access was removed in your Google account. | Do step 1.4, then *Connect Google Drive* again on whichever computer says so. |
| "The recording did not reach the home PC" | The home PC refused it. Either it reached the recording more than a week late, or it restarted halfway through taking it. | Upload the recording again. |
| "That is a 'Web application' client" | The client file is the wrong type. | Make a **Desktop app** client (step 1.5). |
| "No secure key store" (laptop) | The laptop has nowhere safe to keep the sign-in. | On Windows and macOS this does not happen. On Linux, install and unlock a keyring. |
| The browser cannot open the sign-in page at work | The work network blocks Google sign-in pages. | Connect once at home; the sign-in is kept. |

## What it touches

- **Google Drive.** A folder named **Notation**. Notation can see only the
  files it made there, nothing else in your Drive (the `drive.file`
  permission).
- **On the laptop.**
  - The client file and the sign-in, in Notation's own settings folder.
  - The sign-in is sealed by the operating system's key store, so it never
    sits on disk in readable form.
  - Calls go through the same network settings as the laptop's browser,
    including a workplace proxy.
- **On the home PC.** The client file and the sign-in, in the server's data
  folder (`drive/`), next to the server's other secrets.
