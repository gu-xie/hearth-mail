import Foundation

/// Synthetic `example.com` fixtures for Hearth Mail iOS prototype & deterministic tests.
public enum SampleData {
    public static let referenceCalendar: Calendar = {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone.current
        return cal
    }()

    /// Reference "Today": Wednesday, December 16, 2026 (matching the approved design studies).
    public static var referenceToday: Date {
        makeDate(year: 2026, month: 12, day: 16, hour: 9, minute: 0)
    }

    public static func makeDate(year: Int, month: Int, day: Int, hour: Int, minute: Int) -> Date {
        var comps = DateComponents()
        comps.year = year
        comps.month = month
        comps.day = day
        comps.hour = hour
        comps.minute = minute
        return referenceCalendar.date(from: comps) ?? Date()
    }

    public static let accounts: [MailAccount] = [
        MailAccount(id: "personal", name: "Personal", email: "alex@example.com", provider: "Gmail"),
        MailAccount(id: "studio", name: "Studio", email: "studio@example.com", provider: "IMAP")
    ]

    public static let defaultSweepRules: [SweepRule] = [
        SweepRule(
            id: "rule-newsletters-7d",
            title: "Read newsletters older than 7 days",
            description: "Archive read newsletters after 7 days. Starred, needs-reply, deadline, and uncertain mail stay in Inbox.",
            isEnabled: true,
            targetCategory: .newsletters,
            minAgeDays: 7,
            requireRead: true
        ),
        SweepRule(
            id: "rule-promotions-14d",
            title: "Read promotions older than 14 days",
            description: "Archive read promotional offers older than 14 days.",
            isEnabled: false,
            targetCategory: .promotions,
            minAgeDays: 14,
            requireRead: true
        ),
        SweepRule(
            id: "rule-receipts-30d",
            title: "Read receipts older than 30 days",
            description: "Archive older payment receipts once read.",
            isEnabled: false,
            targetCategory: .receipts,
            minAgeDays: 30,
            requireRead: true
        )
    ]

    public static let sampleAttachments: [String] = [
        "Trail map.pdf",
        "Cabin.jpg",
        "Packing list.txt"
    ]

    public static func initialThreads() -> [MailThread] {
        let lakeDate = makeDate(year: 2026, month: 12, day: 19, hour: 10, minute: 0)
        return [
            MailThread(
                id: "thread-maya",
                accountId: "personal",
                senderName: "Maya Chen",
                senderEmail: "maya@example.com",
                subject: "Saturday at the lake",
                preview: "Can you confirm by noon today?",
                timestampLabel: "9:12",
                ageDays: 0,
                category: .primary,
                classificationReason: "Personal request with a deadline",
                aiConfidence: 0.97,
                isUnread: true,
                isStarred: false,
                needsReply: true,
                hasDeadline: true,
                messages: [
                    ThreadMessage(
                        id: "msg-maya-1",
                        senderName: "You",
                        senderEmail: "alex@example.com",
                        recipientSummary: "To Maya Chen",
                        timestampLabel: "Yesterday",
                        body: "Is the cabin still free? I can bring the trail map.",
                        isFromMe: true
                    ),
                    ThreadMessage(
                        id: "msg-maya-2",
                        senderName: "Maya Chen",
                        senderEmail: "maya@example.com",
                        recipientSummary: "To you",
                        timestampLabel: "9:12",
                        body: "The cabin is ours if we confirm by noon. Can you make Saturday?\n\nI attached the map. The north trail starts just past the footbridge.",
                        isFromMe: false,
                        attachments: [
                            MailAttachment(
                                id: "att-trail-map",
                                filename: "Trail map.pdf",
                                mimeType: "application/pdf",
                                sizeDescription: "1 page · 240 KB",
                                previewSummary: "North trail route past the footbridge to Lake Cove."
                            )
                        ],
                        suggestedEvent: SuggestedCalendarEvent(
                            title: "Saturday at the lake",
                            date: lakeDate,
                            durationMinutes: 120,
                            label: "Saturday, 10 AM"
                        )
                    )
                ]
            ),
            MailThread(
                id: "thread-parcel",
                accountId: "personal",
                senderName: "Parcel Post",
                senderEmail: "updates@parcel.example.com",
                subject: "Your package is nearby",
                preview: "Out for delivery this afternoon.",
                timestampLabel: "8:32",
                ageDays: 0,
                category: .shipping,
                classificationReason: "Delivery status",
                aiConfidence: 0.95,
                isUnread: true,
                messages: [
                    ThreadMessage(
                        id: "msg-parcel-1",
                        senderName: "Parcel Post",
                        senderEmail: "updates@parcel.example.com",
                        recipientSummary: "To you",
                        timestampLabel: "8:32",
                        body: "Your package is out for delivery this afternoon between 2:00 PM and 5:00 PM. No signature required."
                    )
                ]
            ),
            MailThread(
                id: "thread-elm",
                accountId: "studio",
                senderName: "Elm Supply",
                senderEmail: "billing@elm.example.com",
                subject: "Your order receipt",
                preview: "Payment received. Order total $24.",
                timestampLabel: "8:05",
                ageDays: 0,
                category: .receipts,
                classificationReason: "Payment confirmation",
                aiConfidence: 0.96,
                isUnread: false,
                isStarred: true,
                messages: [
                    ThreadMessage(
                        id: "msg-elm-1",
                        senderName: "Elm Supply",
                        senderEmail: "billing@elm.example.com",
                        recipientSummary: "To Studio",
                        timestampLabel: "8:05",
                        body: "Thank you for your order with Elm Supply.\n\nItems: Archival cotton paper pack\nOrder total: $24.00\nStatus: Paid."
                    )
                ]
            ),
            MailThread(
                id: "thread-field-sky",
                accountId: "personal",
                senderName: "Field Notes",
                senderEmail: "dispatch@fieldnotes.example.com",
                subject: "A guide to the night sky",
                preview: "Five constellations to look for this week.",
                timestampLabel: "8d",
                ageDays: 8,
                category: .newsletters,
                classificationReason: "Recurring publication",
                aiConfidence: 0.94,
                isUnread: false,
                messages: [
                    ThreadMessage(
                        id: "msg-field-sky-1",
                        senderName: "Field Notes",
                        senderEmail: "dispatch@fieldnotes.example.com",
                        recipientSummary: "To you",
                        timestampLabel: "8 days ago",
                        body: "Five constellations to look for this week as winter skies clear after sunset, plus a note on dark-adaptation."
                    )
                ]
            ),
            MailThread(
                id: "thread-nora",
                accountId: "personal",
                senderName: "Nora Patel",
                senderEmail: "nora@example.com",
                subject: "Kitchen shelves",
                preview: "The oak samples are on the porch.",
                timestampLabel: "9:38",
                ageDays: 0,
                category: .primary,
                classificationReason: "Personal conversation",
                aiConfidence: 0.96,
                isUnread: false,
                isStarred: true,
                messages: [
                    ThreadMessage(
                        id: "msg-nora-1",
                        senderName: "Nora Patel",
                        senderEmail: "nora@example.com",
                        recipientSummary: "To you",
                        timestampLabel: "9:38",
                        body: "The oak samples are on the porch in a brown paper sleeve. Let me know which finish feels right in morning light."
                    )
                ]
            ),
            MailThread(
                id: "thread-circle",
                accountId: "personal",
                senderName: "Circle",
                senderEmail: "notify@circle.example.com",
                subject: "A new connection",
                preview: "Eli accepted your invitation.",
                timestampLabel: "7:40",
                ageDays: 1,
                category: .social,
                classificationReason: "Social network activity",
                aiConfidence: 0.91,
                isUnread: false,
                messages: [
                    ThreadMessage(
                        id: "msg-circle-1",
                        senderName: "Circle",
                        senderEmail: "notify@circle.example.com",
                        recipientSummary: "To you",
                        timestampLabel: "7:40",
                        body: "Eli accepted your invitation to connect on Circle."
                    )
                ]
            ),
            MailThread(
                id: "thread-oak",
                accountId: "studio",
                senderName: "Oak Studio",
                senderEmail: "hello@oakstudio.example.com",
                subject: "Weekend sale",
                preview: "Save on prints through Sunday.",
                timestampLabel: "7:22",
                ageDays: 2,
                category: .promotions,
                classificationReason: "Discount offer",
                aiConfidence: 0.92,
                isUnread: false,
                messages: [
                    ThreadMessage(
                        id: "msg-oak-1",
                        senderName: "Oak Studio",
                        senderEmail: "hello@oakstudio.example.com",
                        recipientSummary: "To Studio",
                        timestampLabel: "7:22",
                        body: "Save 20% on archival studio prints through Sunday evening."
                    )
                ]
            ),
            MailThread(
                id: "thread-studio-north",
                accountId: "studio",
                senderName: "Studio North",
                senderEmail: "journal@studionorth.example.com",
                subject: "The print journal",
                preview: "Meet the artists behind our latest issue.",
                timestampLabel: "10d",
                ageDays: 10,
                category: .newsletters,
                classificationReason: "Recurring publication",
                aiConfidence: 0.93,
                isUnread: false,
                messages: [
                    ThreadMessage(
                        id: "msg-studio-north-1",
                        senderName: "Studio North",
                        senderEmail: "journal@studionorth.example.com",
                        recipientSummary: "To Studio",
                        timestampLabel: "10 days ago",
                        body: "Meet the three printmakers behind our winter issue, with studio notes on letterpress ink mixing."
                    )
                ]
            ),
            MailThread(
                id: "thread-greenhouse",
                accountId: "personal",
                senderName: "The Greenhouse",
                senderEmail: "notes@greenhouse.example.com",
                subject: "Winter planting guide",
                preview: "A small garden for your windowsill.",
                timestampLabel: "14d",
                ageDays: 14,
                category: .newsletters,
                classificationReason: "Recurring publication",
                aiConfidence: 0.94,
                isUnread: false,
                messages: [
                    ThreadMessage(
                        id: "msg-greenhouse-1",
                        senderName: "The Greenhouse",
                        senderEmail: "notes@greenhouse.example.com",
                        recipientSummary: "To you",
                        timestampLabel: "14 days ago",
                        body: "Four herbs that thrive on a bright winter windowsill with minimal watering."
                    )
                ]
            )
        ]
    }

    /// Three simulated incoming messages for the live auto-sorting demo.
    public static func incomingQueue() -> [MailThread] {
        [
            MailThread(
                id: "thread-harbor-security",
                accountId: "personal",
                senderName: "Harbor",
                senderEmail: "security@harbor.example.com",
                subject: "Security alert",
                preview: "A new sign-in was detected.",
                timestampLabel: "Now",
                ageDays: 0,
                category: .security,
                classificationReason: "Sign-in warning",
                aiConfidence: 0.97,
                isUnread: true,
                isSuspicious: true,
                messages: [
                    ThreadMessage(
                        id: "msg-harbor-1",
                        senderName: "Harbor",
                        senderEmail: "security@harbor.example.com",
                        recipientSummary: "To you",
                        timestampLabel: "Now",
                        body: "A new sign-in to your Harbor account was detected. If this wasn’t you, review your active sessions."
                    )
                ]
            ),
            MailThread(
                id: "thread-paper-mill",
                accountId: "studio",
                senderName: "Paper Mill",
                senderEmail: "receipts@papermill.example.com",
                subject: "Your receipt",
                preview: "Thank you for your purchase.",
                timestampLabel: "Now",
                ageDays: 0,
                category: .receipts,
                classificationReason: "Payment confirmation",
                aiConfidence: 0.95,
                isUnread: true,
                messages: [
                    ThreadMessage(
                        id: "msg-paper-mill-1",
                        senderName: "Paper Mill",
                        senderEmail: "receipts@papermill.example.com",
                        recipientSummary: "To Studio",
                        timestampLabel: "Now",
                        body: "Thank you for your purchase. Your receipt for $18.50 is attached for your records."
                    )
                ]
            ),
            MailThread(
                id: "thread-post-house",
                accountId: "personal",
                senderName: "Post House",
                senderEmail: "shipping@posthouse.example.com",
                subject: "Your parcel shipped",
                preview: "Your order is on the way.",
                timestampLabel: "Now",
                ageDays: 0,
                category: .shipping,
                classificationReason: "Delivery status",
                aiConfidence: 0.95,
                isUnread: true,
                messages: [
                    ThreadMessage(
                        id: "msg-post-house-1",
                        senderName: "Post House",
                        senderEmail: "shipping@posthouse.example.com",
                        recipientSummary: "To you",
                        timestampLabel: "Now",
                        body: "Your parcel from Post House has shipped and is expected to arrive Thursday."
                    )
                ]
            )
        ]
    }

    public static func nextDayNewsletter() -> MailThread {
        MailThread(
            id: "thread-field-winter",
            accountId: "personal",
            senderName: "Field Notes",
            senderEmail: "dispatch@fieldnotes.example.com",
            subject: "A winter walk",
            preview: "Three trails for the first snowfall.",
            timestampLabel: "21d",
            ageDays: 21,
            category: .newsletters,
            classificationReason: "Recurring publication",
            aiConfidence: 0.94,
            isUnread: false,
            messages: [
                ThreadMessage(
                    id: "msg-field-winter-1",
                    senderName: "Field Notes",
                    senderEmail: "dispatch@fieldnotes.example.com",
                    recipientSummary: "To you",
                    timestampLabel: "21 days ago",
                    body: "Three quiet ridge trails to walk after the first snowfall of the season."
                )
            ]
        )
    }

    public static func initialCalendarEvents() -> [CalendarEvent] {
        [
            CalendarEvent(
                id: "evt-studio-planning",
                title: "Studio planning",
                startDate: makeDate(year: 2026, month: 12, day: 16, hour: 9, minute: 0),
                durationMinutes: 30,
                location: "Studio desk",
                organizer: "Alex",
                calendarName: "Studio",
                tone: .sky,
                meetingLink: MeetingLink.from(string: "https://meet.google.com/abc-defg-hij")
            ),
            CalendarEvent(
                id: "evt-print-review",
                title: "Print review",
                startDate: makeDate(year: 2026, month: 12, day: 16, hour: 11, minute: 30),
                durationMinutes: 45,
                location: "Design room · Second floor",
                organizer: "Studio North",
                calendarName: "Studio",
                relatedEmailSubject: "The print journal",
                invitationStatus: .pending,
                tone: .sage,
                meetingLink: MeetingLink.from(string: "https://us02web.zoom.us/j/80000000000")
            ),
            CalendarEvent(
                id: "evt-coffee-maya",
                title: "Coffee with Maya",
                startDate: makeDate(year: 2026, month: 12, day: 16, hour: 14, minute: 0),
                durationMinutes: 30,
                location: "Cedar Roasters",
                organizer: "Maya Chen",
                calendarName: "Personal",
                relatedEmailSubject: "Saturday at the lake",
                invitationStatus: .accepted,
                tone: .plum
            ),
            CalendarEvent(
                id: "evt-pick-up-samples",
                title: "Pick up samples",
                startDate: makeDate(year: 2026, month: 12, day: 16, hour: 17, minute: 30),
                durationMinutes: 30,
                location: "Oak Workshop",
                organizer: "Nora Patel",
                calendarName: "Personal",
                tone: .sky
            ),
            CalendarEvent(
                id: "evt-design-sync",
                title: "Design sync",
                startDate: makeDate(year: 2026, month: 12, day: 17, hour: 10, minute: 0),
                durationMinutes: 60,
                location: "Studio room B",
                organizer: "Studio North",
                calendarName: "Studio",
                invitationStatus: .accepted,
                tone: .sage,
                meetingLink: MeetingLink.from(string: "https://teams.microsoft.com/l/meetup-join/19%3ameeting_hearthdemo%40thread.v2/0")
            ),
            CalendarEvent(
                id: "evt-print-pickup",
                title: "Print pickup",
                startDate: makeDate(year: 2026, month: 12, day: 17, hour: 14, minute: 30),
                durationMinutes: 45,
                location: "Paper Mill",
                organizer: "Alex",
                calendarName: "Studio",
                tone: .plum
            ),
            CalendarEvent(
                id: "evt-weekly-review",
                title: "Weekly review",
                startDate: makeDate(year: 2026, month: 12, day: 18, hour: 9, minute: 15),
                durationMinutes: 45,
                location: "Home desk",
                organizer: "Alex",
                calendarName: "Personal",
                tone: .sky
            ),
            CalendarEvent(
                id: "evt-lunch",
                title: "Lunch",
                startDate: makeDate(year: 2026, month: 12, day: 18, hour: 13, minute: 0),
                durationMinutes: 60,
                location: "Harbor Market",
                organizer: "Nora Patel",
                calendarName: "Personal",
                tone: .sage
            ),
            CalendarEvent(
                id: "evt-studio-visit",
                title: "Studio visit",
                startDate: makeDate(year: 2026, month: 12, day: 15, hour: 11, minute: 0),
                durationMinutes: 60,
                location: "North Annex",
                organizer: "Studio North",
                calendarName: "Studio",
                tone: .plum
            )
        ]
    }

    public static func initialNetworkLog() -> [NetworkActivityEntry] {
        [
            NetworkActivityEntry(
                timestampLabel: "9:41",
                service: "Automatic sorting",
                detail: "9 messages classified on device",
                stayedOnDevice: true
            ),
            NetworkActivityEntry(
                timestampLabel: "9:39",
                service: "Sweep safety check",
                detail: "Protected starred & deadline mail locally",
                stayedOnDevice: true
            ),
            NetworkActivityEntry(
                timestampLabel: "9:35",
                service: "Local prototype mode",
                detail: "Zero external network requests made",
                stayedOnDevice: true
            )
        ]
    }
}
