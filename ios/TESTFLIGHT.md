# Hearth Mail internal TestFlight beta

Open **Sign in with Google** to connect one or more Gmail or Google Workspace accounts. Signing in once connects Gmail, your primary Google Calendar, and Google Contacts simultaneously. **Explore the sample inbox** opens a separate fictional mailbox. If you start there, open **Settings → Connect Gmail** at any time.

## Connected accounts

1. Choose a test account you control and grant Gmail, Calendar, and Contacts access in the single Google consent screen. You land straight in your live syncing inbox with no second Calendar setup step. Open **Settings → Add another Gmail account** (or **Mailboxes → Add another Gmail account**) to sync multiple Gmail accounts into the unified inbox.
2. Pull down to refresh or use **Settings → Sync now**. Returning to the foreground also refreshes Mail, Calendar, and Contacts. **Load earlier mail** expands the window in groups of 25 up to 200 per account.
3. Open a conversation and swipe from the left edge to glide back to the inbox, or swipe horizontally left/right inside an email to move directly between adjacent conversations.
4. Use a low-stakes message for the first test. Opening a conversation marks it read. Star it, check Gmail, then unstar it and mark it unread. Swipe right to archive and tap **Undo**. Check Gmail again. Changes affect real messages. You can also change a star in Gmail and refresh Hearth Mail.
5. Go offline, make one change, close and reopen the app, reconnect and refresh. The pending count should clear once Gmail accepts the change. Reauthorization must use the same Google account.
6. Save a local draft and snooze a message. In **Compose**, use the **From** switcher when multiple Gmail accounts are connected and test recipient autocomplete powered by synced Google Contacts. Review every sweep before archiving. Automatic sample-day sweeps are unavailable on connected mail.
7. Test iPhone Duo with an active system status display. On the cover, check that Inbox, Calendar, Mailboxes and Settings sit below the status area. On the open display check the reader's star, Split and calendar inspector. The flame should stay in the same place when switching views.

The local mailbox uses iOS complete file protection and is excluded from backup. Per-account OAuth tokens are stored in Keychain (`WhenUnlockedThisDeviceOnly`). **Settings → Disconnect** removes an individual account's cached mail, drafts, events, and contacts (or all device data when disconnecting the last account). Changes already submitted to Google can still complete. To revoke the grant, use your Google Account.

## Sending with Gmail

1. Open the flame and choose **Compose**. Use a test address you control. To, Cc and Bcc accept comma-separated email addresses. Format a short message and tap **Send**. Compose should close immediately. Tap **Undo** in the small banner within five seconds to reopen the same draft with its formatting intact. If you already opened a second draft, Undo leaves it open and keeps the first message in **Drafts**. Leaving the app during the countdown also cancels submission.
2. When you intend to send, tap **Send** again and keep reading while the countdown finishes. If the send fails, choose **Review** or open **Mailboxes → Drafts**. Verify the received text and formatting, then reply and check the thread in Gmail. Forwarding copies text only. Attachments and Send later are unavailable on connected accounts.
3. **Mailboxes → Sent** shows up to 100 recent sends from this device. For unconfirmed delivery check the full **Sent** folder in Gmail before retrying. The app never automatically retries an email. AI suggestions cannot send messages.

## Google Calendar

1. Open **Settings → Google Calendar** or the calendar icon by the month heading, then **Connect Google Calendar**. Grant calendar list and event access. Declining leaves mail available. Only your primary calendar starts selected. Other calendars can be added with **Apply selection**.
2. Verify a recurring event, an all-day event and an overlapping pair. The app refreshes when it opens, on inbox pull-to-refresh, with **Sync now**, and as you navigate beyond the cached window (30 days back and 90 ahead). A failed refresh keeps the last complete schedule. Changes to Google events need a connection.
3. Tap the flame, choose **New Event** and check the calendar destination. Choose **On this device** to keep an event local. Try a private event on your Google calendar, confirm it in Google, edit it and delete it. The editor does not invite guests. Existing local events never upload automatically.
4. Only your own ordinary events without other attendees can be edited or deleted here. For recurring events only the selected occurrence changes. A response on a primary-calendar invitation can notify the organizer. Confirm it only if intended.
5. Turning off Calendar sync removes its cache and keeps Gmail and local events. Revoke external permissions from your Google Account.

## Decision and drafting APIs

Choose either role during setup or in **Settings → AI Models**. They have separate credentials and permissions. Enter API keys only on the phone. Each saved key is stored in this device's Keychain. Changing the server clears the key.

| Role | Available options | What an enabled API receives |
| --- | --- | --- |
| Decision model | On-device rules, Jev, Jev compatible, OpenAI compatible, Off | Subject up to 240 characters and up to 1,200 characters of message text for each eligible conversation. |
| Drafting model | Off, OpenAI compatible, Anthropic | Your instruction and selection or draft body when you ask for an edit. Compare the suggestion before applying it. |

1. Select a provider and enter its model ID. For a compatible server, enter the base URL. The app supports the System One, Chat Completions and Anthropic Messages formats. Use HTTPS. Keyless HTTP is restricted to private IPv4, local IPv6, or loopback addresses and is unencrypted. On the phone, loopback refers to the phone itself.
2. Tap **Test connection** to send a fictional example. The provider may charge for it. Review the data disclosure, enable processing for that host and tap **Save settings**. Use providers that do not train on your data.
3. A decision model enabled during setup can process the first sync. Later it can process new messages and earlier conversations you load. Enabling or switching providers in Settings leaves previously downloaded conversations out until you confirm **Sort downloaded mail**. Check **Settings → What Left My iPhone** for a session summary. If a request fails, on-device sorting remains available.
4. For drafting, open **Compose**, select a passage and ask for a rewrite. Compare **Keep original** and **Apply**. Check that the rest of the draft is unchanged. You can turn off either API and remove its key separately.

## Sample inbox

Sample mail, drafts, events, sweep rules and history reset when the app process restarts. The mailbox choice and app preferences persist. **Settings → Reset sample data** starts a fresh sample session. The sample calendar uses December 16, 2026 as Today for repeatable tests. Send and Send later are simulations. Sample writing suggestions use local examples. Use fictional details.

1. Open a message, return to the inbox, then tap its right-hand category label. Check the reason and choose another category. Open **Settings → Add sample mail** to try automatic sorting.
2. Swipe right to archive and tap **Undo**. Swipe left across a label to snooze. Release a short swipe to cancel. The swipe directions can be swapped in Settings.
3. Tap the flame, then **Review Sweep**. With all accounts and the default rules, three messages qualify. Deselect one, archive the other two, and restore them from **History & Undo**. Switch accounts in Mailboxes and check the scope again.
4. Under **Auto-Sweep**, compare Suggest, Assist and Automatic. Assist stages a sample day for review. Automatic archives eligible mail only when you run a sample day. No background scheduler runs in this preview.
5. Open **Compose** or reply, format some text, select a passage, and try **Ask AI**. Compare **Keep original** and **Apply**. Close the composer and reopen the draft under **Mailboxes → Drafts**. Try Send, Undo and Send later.
6. Switch to Calendar, change the day and compare Agenda, Timeline and the multi-day view. Add an event from the flame. Try a conflicting time and check that your input survives the warning.
7. Check the light and dark themes, larger text, and both Duo displays. On the cover, use the thumb rail. On the wider screen, try the live reader, Split and the calendar inspector.

For feedback, include the build number shown in Settings, device, orientation, theme and the shortest sequence that reproduces the issue. Keep screenshots free of personal information.

## Testing on your own iPhone

An upload and a TestFlight invitation are separate steps. In [App Store Connect](https://appstoreconnect.apple.com/apps), open **Hearth Mail → TestFlight** and confirm that Apple has finished processing the intended build.

1. Under **Internal Testing**, create a private group for yourself with automatic distribution off. If reusing a group, check that it contains only your account.
2. Select **Add Builds**, choose the intended internal build and add the testing notes below. Use **Invite Testers** to add only your own existing App Store Connect user.
3. Open the invitation on your iPhone, accept it in [TestFlight](https://apps.apple.com/app/testflight/id899247664) and install Hearth Mail. Check the build number in Settings.

Suggested text for **What to Test**

> Try the sample inbox or connect a test Gmail account. Send a message to yourself and test the five-second Undo. Archive, read status and stars sync to Gmail. Optionally connect Google Calendar, verify your schedule and test creating and editing a private event. These actions affect your real account. Drafts stay local. Keep personal mail and API keys out of feedback.

See Apple's [internal testing instructions](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers/) for group membership and build access.

## Local verification

Run from the repository root with Xcode and its simulator runtime installed.

For Google Sign-In, enable the Gmail API, allow the test account in your OAuth audience and create an iOS OAuth client for `com.hearthmail.ios`. Use your own project and client. Set `GOOGLE_IOS_PLIST` to your downloaded iOS client plist outside the checkout. Keep the generated configuration outside the checkout too.

To test Calendar, enable the Google Calendar API in that same project and configure the OAuth audience for `https://www.googleapis.com/auth/calendar.calendarlist.readonly` and `https://www.googleapis.com/auth/calendar.events`. Gmail sending uses the existing `https://www.googleapis.com/auth/gmail.modify` grant. There is no separate send scope or second iOS client.

```sh
export HEARTH_IOS_XCCONFIG="$HOME/src/hearth-ios-builds/Google.xcconfig"
python3 ios/scripts/configure_google.py "$GOOGLE_IOS_PLIST" "$HEARTH_IOS_XCCONFIG"
```

The sample app and offline tests also work with `HEARTH_IOS_XCCONFIG` unset. The system Google authorization test skips when no client is configured. With a client, that test cancels before authentication. A loopback HTTP fixture drives the real mail, calendar and model clients, including manual sending, calendar writes, label writes and Undo, without using a personal mailbox or a paid model.

```sh
ios/scripts/verify_ios.sh
ios/scripts/verify_ios.sh --simulator "iPhone Duo" --screenshots "$HOME/src/hearth-ios-review/duo"
```

The simulator argument accepts a name or UDID. The script regenerates the Xcode project and runs unit tests, seeded simulations and UI tests. Screenshots use the active display and synthetic data, without changing system appearance. Change the Duo posture in Device Hub and rerun to capture the other display. A layout override alone cannot unfold the simulator.

## Xcode Cloud

The **Hearth Mail iOS** workflow watches changes under `ios/` on `ios/connected-beta` and `main`. Push a commit to one of those branches to build for an iOS device and run the shared `HearthMail` scheme on an iPhone simulator. You can also start a build from App Store Connect. Check the commit and both actions under Xcode Cloud before relying on a result.

The cloud build uses the sample inbox, synthetic mail and calendar fixtures, and local test servers. The Google sign-in cancellation test skips when no client is configured. Use the private configuration above to test sign-in locally. Keep the App Store Connect key, Google client settings, real mail, and model keys out of the checkout and the build environment.

After adding or removing Swift files, run `python3 ios/scripts/generate_xcodeproj.py` and commit the updated project and shared scheme. Keep the Swift package lockfile and the shared Xcode Cloud manifest in version control. The workflow builds and tests only. TestFlight distribution is a separate step.

## Internal distribution

Use the private `HEARTH_IOS_XCCONFIG` above and the intended paid team signed in to Xcode. Set `HEARTH_IOS_TEAM_ID` locally. The App Store Connect record must match `com.hearthmail.ios`. If it is missing, create the iOS record for Hearth Mail in Organizer or App Store Connect before validation.

```sh
ios/scripts/internal_testflight.sh --export
# Set ARCHIVE to the .xcarchive path printed by the export.
ios/scripts/internal_testflight.sh --validate --archive "$ARCHIVE"
ios/scripts/internal_testflight.sh --upload --archive "$ARCHIVE"
```

The default operation is a local export. Xcode creates a generic device archive and signs it for distribution during export. This works without registering a development device. The script verifies the exported IPA signature and beta entitlements. Validation contacts Apple. Only the upload operation sends a build for TestFlight processing. All three operations set `testFlightInternalTestingOnly`. The script never modifies tester groups, sends invitations or submits a public release.

### Signing while the screen is locked

For [Xcode cloud signing](https://developer.apple.com/videos/play/wwdc2021/10204/) without an interactive Xcode login, use `--api-key` with a dedicated [App Store Connect team key](https://developer.apple.com/documentation/appstoreconnectapi/creating-api-keys-for-app-store-connect-api). Choose the least access that permits provisioning, cloud signing and upload. A team key's role applies across the team's apps. Anyone with access to that file can exercise its permissions, including processes running as your user while the screen is locked.

Keep the original `AuthKey_<KEY_ID>.p8` file and a plain text `issuer-id` file containing only the issuer UUID in `~/.config/hearth-mail/testflight` or set `HEARTH_IOS_ASC_DIR` to a dedicated absolute directory outside the checkout. Use mode `700` for the directory and `600` or `400` for both files. Keep `HEARTH_IOS_TEAM_ID` set for distribution. The issuer UUID and developer team ID are different.

```sh
# Offline only. Omit --archive to check just the key.
ios/scripts/internal_testflight.sh --api-key --check --archive "$ARCHIVE"
```

The check verifies local inputs only. It cannot confirm Apple's permissions. When ready, add `--api-key` to the export, validation or upload command above. The first live check should be `--export`. A missing or malformed key stops the command before distribution. The Mac must be awake with the files accessible.

Keep build folders, private configuration, signing data, distribution logs and Xcode result bundles outside the repository. Check the processed build in App Store Connect before reporting it ready for testing. Reassess the privacy manifest and encryption declaration whenever the services or data flows change.
