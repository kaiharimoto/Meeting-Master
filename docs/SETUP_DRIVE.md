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
> trying it out with a test recording. Until compliance has said yes, press
> **Disconnect** on both computers when you have finished testing, so no real
> meeting goes that way by accident.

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
     email. Leave the logo, app domain and authorised domain fields empty;
     a Desktop app does not need them.
   - **Audience: External.** If the account is a Google Workspace one and the
     page offers **Internal**, choose that instead; then skip step 4.
4. **Publish it.** Google asks for a public **home page** and **privacy
   policy** first (*Branding*). A free GitHub Pages site will do: a public
   repository named `<your-github-name>.github.io` holding a short home page
   and a privacy policy saying what Notation does with Drive. Put both links
   on *Branding*, add `<your-github-name>.github.io` under *Authorized
   domains*, and *Save*. Then *Audience* → *Publish app* → confirm, so the
   status says **In production**.
   *Not ready to publish?* Under *Audience* → *Test users*, add the account
   you sign in with. That works at once, with the weekly sign-out below.
   *Why this matters:* while it says *Testing*, Google signs both computers
   out of Drive **every seven days**. The relay would stop each week, with a
   message telling you to connect again.
   Notation asks only for its own files in your Drive and your email address.
   Google does not ask for a review of an app that asks for that little.
5. **Make the client file.** *Clients* → *Create client*.
   - Application type: **Desktop app**. Not *Web application*: Notation
     refuses that type, because it cannot sign in from a computer.
   - Name it `Notation` → *Create*.
   - **Download JSON before you close that window.** Google shows the
     client's secret only when the client is created, and the file is no
     use without it. This file is the client file the next steps ask for.
     Keep it; you will load the same file on both computers.
   - *Missed it?* Open the client, choose *Add secret*, and download the file
     again. Or delete the client and make a new one; nothing else depends on
     it yet.

## 2. Connect the home PC

On the home PC, open `http://127.0.0.1:8080/setup` and find the **Google Drive
relay** card.

1. Under *Client file*, choose the JSON file → *Save client file*.
2. *Connect Google Drive*. Google's sign-in opens **in your web browser**,
   not in Notation. Sign in with the account.
   - "**Google hasn't verified this app**": expected for your own app. Choose
     *Advanced* → *Go to Notation (unsafe)*.
   - **Tick the box** "See, edit, create, and delete only the specific Google
     Drive files you use with this app", then *Continue*. Left empty, the
     sign-in goes through but Drive refuses every request ("insufficient
     authentication scopes"). If no browser tab
   opens, use the *Open Google's sign-in page* link that appears.
3. The card now says *Signed in as* your account, and when it last checked
   Drive (every half minute).

If your account is a Google Workspace one, its admin may block apps they
have not approved; the sign-in page then says the app is blocked. Ask the
admin to allow it, or try it out with a personal account first.

## 3. Connect the laptop

In Notation on the laptop: **Settings** → *Reach the home server*.

1. Copy the client file to the laptop the way you would any private file
   (a USB stick, or an email to yourself). It is a key to your relay: do not
   share it.
2. *Load Google client file…* → choose the **same** JSON file.
3. *Connect Google Drive* → your web browser opens → sign in with the
   **same** account, and tick the Drive box as in step 2. The browser says you can close the tab. If you
   closed it too soon, press the button again (it now says *Open the sign-in
   again*).
4. Leave *Reach the home server* on **Automatically**. The laptop goes
   directly when it can (at home), and through Drive when it cannot (at
   work).

**It has to be the same client file and the same account on both computers.**
Notation can only see the files it made itself in that one Drive. With a
different file or a different account, each computer sees an empty folder.
The laptop then waits for a home PC that never answers.

## 4. Check it

At home, set *Reach the home server* to **Through Google Drive only** and
press **Save**:

1. The server status (bottom of the sidebar) should say **Online via Google
   Drive** within half a minute. If it says *Server unreachable*, click it:
   the *Why* line says what to fix.
2. Record a few seconds and upload it.
3. The meeting says it is waiting for the home PC to collect it. Within a
   minute it moves on to transcribing.
4. When the notes are ready, a notification appears if Notation is not in
   front.

Set it back to **Automatically** and press **Save** afterwards.

## Using it

- **Upload as usual.** Through Drive the upload finishes as soon as the
  recording is in Drive. You can close the laptop. The home PC collects it
  the next time it checks, every half minute while it is awake, or when it
  wakes.
- **The AI runs straight away.** Through Drive there may be nobody at the
  laptop to check the names first and click *Start AI*. So the home PC writes
  the notes in one go. You can still fix the names afterwards and run *Start
  AI* again.
- **The home PC works only while it is awake.** To find the notes ready in
  the morning, set it not to sleep overnight (or to wake for the server).
- **The notification** comes when the notes are ready (or when they could
  not be written), if Notation is open but not the window in front. That
  holds for every meeting sent through Drive, not only the one on screen:
  starting a new meeting does not stop the app following the last one. It
  names the meeting, and clicking it opens that meeting. Running *Retry
  summary* or *Start AI* again is followed the same way. **History** says
  where each one stands (waiting for the home PC, notes ready, could not
  finish). If Notation was closed when the notes were finished, the
  notification comes when you next open it (for the meeting on screen, the
  app says so itself). Open the meeting to adjust the notes; a meeting that
  could not finish shows why when you open it.
- **Sending it again** while the home PC still has it asks first: the home
  PC would make the notes twice.
- **Nothing piles up in your Drive.** Each request, recording and answer is
  deleted as soon as it is read.
  - An answer the laptop never collects is cleared after an hour. The
    exception is the short note that tells the laptop which job its
    recording became; that is kept for 30 days, in case the laptop stays
    shut. So is the answer to a request the home PC could not read, since
    it may have been a recording.
  - A recording waits for the home PC for up to a week. If the home PC has
    not collected it by then, the laptop takes it back out of Drive and the
    meeting says to upload it again. (Only while Notation is open on the
    laptop. If it stays shut, the recording stays in Drive until Notation is
    next opened, or, if that is more than eight days later, until you open
    that meeting.)
- **Don't move or delete files in the Notation folder by hand.** A file that
  is half-read when it disappears just gets an error, and you send it again.

## When something is wrong

| What you see | What it means | What to do |
| --- | --- | --- |
| "The home PC has never checked Drive" | The home PC is not connected to Drive, or it uses a different client file or account. Its dashboard can say *running* and still be on another account. | On the home PC's dashboard, check the account it names. Do step 2 again with the same file and account as the laptop. |
| "It last checked Drive … — it may be asleep or off, or signed out" | The home PC is asleep, off, its server is not running, or Google signed it out of Drive. | Wake it and look at its dashboard's Drive card. The recording waits safely in Drive for up to a week. |
| "Google says the sign-in client … no longer exists" | The OAuth client was deleted in Google Cloud, or by Google after a long time unused. | Make a new Desktop app client (step 1.5), load its file on both computers (steps 2 and 3), then *Connect Google Drive* again. |
| "Google signed in, but without permission to use Notation's own files" or "403: Request had insufficient authentication scopes" | The Drive box on Google's sign-in page was left unticked. | *Connect Google Drive* again on that computer and tick "See, edit, create, and delete only the specific Google Drive files you use with this app". |
| "Not completed the Google verification process … Error 403: access_denied" | The app is in *Testing* and your account is not a test user. | Step 1.4: publish it, or add your account under *Test users*. |
| "Google signed this laptop out of Drive … In production" | The consent screen is still in *Testing* (it happens every 7 days), or access was removed in your Google account. | Do step 1.4, then *Connect Google Drive* again on whichever computer says so. |
| "The recording did not reach the home PC" | The home PC refused it, or never collected it within a week; the message says why (more than a week late, a restart halfway through, a connection code that no longer matches). | Do what the message says, then press *Upload again*. |
| "The home PC took the recording, but its answer went missing" | The home PC took the recording, but the note saying which job it became went missing (for example, deleted by hand). | The notes are probably on the home PC's dashboard under *Jobs*. To have them in the meeting, press *Upload again*. |
| "The home PC could not transcribe the recording" | The home server failed, or restarted, before the transcript was made. | Press *Upload again*. |
| "The client file has no client_id/client_secret pair in it" | The file was downloaded without its secret. | Step 1.5, *Missed it?* |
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
