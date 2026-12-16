// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SEND_LATER_MAX_LEAD_ERROR,
  SEND_LATER_MIN_LEAD_ERROR,
  computeSendLaterPresets,
  defaultCustomPickerDate,
  formatLocalDateInputValue,
  formatLocalTimeInputValue,
  formatScheduledBannerTime,
  formatScheduledChipTime,
  formatScheduledClockTime,
  formatScheduledShortDate,
  formatScheduledTimeLabel,
  formatUtcOffsetLabel,
  getDeviceTimeZoneDisplay,
  notifyDeviceTimeZoneCheckForTest,
  parseLocalDateAndTimeInputs,
  useDeviceTimeZone,
  validateCustomScheduleTime,
} from "../sendLaterTime";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("sendLaterTime pure presets, validation & timezone formatting (AC 58, 59, 69)", () => {
  it("AC 58: shows Later today (6:00 PM), Tomorrow morning (8:00 AM), and Monday morning (8:00 AM) on a weekday before 5:00 PM", () => {
    // Tuesday, Dec 15, 2026 at 10:15 AM local
    const now = new Date(2026, 11, 15, 10, 15, 0, 0);
    const presets = computeSendLaterPresets(now);

    expect(presets.map((p) => p.id)).toEqual([
      "later_today",
      "tomorrow_morning",
      "monday_morning",
    ]);

    expect(presets[0].label).toBe("Later today");
    expect(presets[0].hint).toBe("6:00 PM");
    expect(presets[0].date.getFullYear()).toBe(2026);
    expect(presets[0].date.getMonth()).toBe(11);
    expect(presets[0].date.getDate()).toBe(15);
    expect(presets[0].date.getHours()).toBe(18);
    expect(presets[0].date.getMinutes()).toBe(0);
    expect(presets[0].sendAtIso).toBe(presets[0].date.toISOString());

    expect(presets[1].label).toBe("Tomorrow morning");
    expect(presets[1].hint).toBe("Wed 8:00 AM");
    expect(presets[1].date.getDate()).toBe(16);
    expect(presets[1].date.getHours()).toBe(8);

    expect(presets[2].label).toBe("Monday morning");
    expect(presets[2].hint).toBe("Dec 21, 8:00 AM");
    expect(presets[2].date.getDay()).toBe(1);
    expect(presets[2].date.getDate()).toBe(21);
    expect(presets[2].date.getHours()).toBe(8);
  });

  it("AC 58: hides Later today at or after 5:00 PM local", () => {
    // Tuesday, Dec 15, 2026 at 5:00 PM local
    const atFivePm = new Date(2026, 11, 15, 17, 0, 0, 0);
    expect(computeSendLaterPresets(atFivePm).map((p) => p.id)).toEqual([
      "tomorrow_morning",
      "monday_morning",
    ]);

    // 4:59 PM still includes Later today
    const beforeFivePm = new Date(2026, 11, 15, 16, 59, 0, 0);
    expect(computeSendLaterPresets(beforeFivePm).map((p) => p.id)).toEqual([
      "later_today",
      "tomorrow_morning",
      "monday_morning",
    ]);
  });

  it("AC 58: hides Monday morning on Sunday (since Tomorrow morning is Monday) and computes +7 days on Monday", () => {
    // Sunday, Dec 20, 2026 at 10:00 AM local
    const sundayMorning = new Date(2026, 11, 20, 10, 0, 0, 0);
    const sundayPresets = computeSendLaterPresets(sundayMorning);
    expect(sundayPresets.map((p) => p.id)).toEqual([
      "later_today",
      "tomorrow_morning",
    ]);
    expect(sundayPresets[1].hint).toBe("Mon 8:00 AM");

    // Sunday at 6:00 PM local -> only Tomorrow morning
    const sundayEvening = new Date(2026, 11, 20, 18, 0, 0, 0);
    expect(computeSendLaterPresets(sundayEvening).map((p) => p.id)).toEqual([
      "tomorrow_morning",
    ]);

    // Monday, Dec 21, 2026 at 9:00 AM local -> Monday morning is next Monday (Dec 28)
    const mondayMorning = new Date(2026, 11, 21, 9, 0, 0, 0);
    const mondayPresets = computeSendLaterPresets(mondayMorning);
    expect(mondayPresets.map((p) => p.id)).toEqual([
      "later_today",
      "tomorrow_morning",
      "monday_morning",
    ]);
    expect(mondayPresets[2].date.getDate()).toBe(28);
  });

  it("handles year rollover cleanly for Tomorrow morning and Monday morning", () => {
    // Thursday, Dec 31, 2026 at 11:00 AM local
    const newYearsEve = new Date(2026, 11, 31, 11, 0, 0, 0);
    const presets = computeSendLaterPresets(newYearsEve);
    expect(presets[1].date.getFullYear()).toBe(2027);
    expect(presets[1].date.getMonth()).toBe(0);
    expect(presets[1].date.getDate()).toBe(1);
    expect(presets[2].date.getFullYear()).toBe(2027);
    expect(presets[2].date.getDay()).toBe(1);
    expect(presets[2].hint).toContain("2027");
  });

  it("AC 59: validates custom schedule times against >= 1 minute and <= 1 year bounds", () => {
    const now = new Date(2026, 11, 15, 10, 0, 0, 0);

    expect(validateCustomScheduleTime(null, now)).toEqual({
      valid: false,
      error: SEND_LATER_MIN_LEAD_ERROR,
    });
    expect(validateCustomScheduleTime(new Date("invalid"), now)).toEqual({
      valid: false,
      error: SEND_LATER_MIN_LEAD_ERROR,
    });

    // Past time
    expect(
      validateCustomScheduleTime(new Date(now.getTime() - 60_000), now),
    ).toEqual({
      valid: false,
      error: "Pick a time at least 1 minute from now.",
    });

    // 59 seconds ahead -> still rejected
    expect(
      validateCustomScheduleTime(new Date(now.getTime() + 59_000), now),
    ).toEqual({
      valid: false,
      error: "Pick a time at least 1 minute from now.",
    });

    // Exactly 60 seconds ahead -> accepted
    const atOneMin = new Date(now.getTime() + 60_000);
    const validRes = validateCustomScheduleTime(atOneMin, now);
    expect(validRes.valid).toBe(true);
    if (validRes.valid) {
      expect(validRes.sendAtIso).toBe(atOneMin.toISOString());
    }

    // 1 year ahead -> accepted
    const atOneYear = new Date(2027, 11, 15, 10, 0, 0, 0);
    expect(validateCustomScheduleTime(atOneYear, now).valid).toBe(true);

    // 1 year + 1 minute ahead -> rejected
    const overOneYear = new Date(2027, 11, 15, 10, 1, 0, 0);
    expect(validateCustomScheduleTime(overOneYear, now)).toEqual({
      valid: false,
      error: SEND_LATER_MAX_LEAD_ERROR,
    });
  });

  it("parses and formats local date/time input values and rejects impossible calendar dates", () => {
    const parsed = parseLocalDateAndTimeInputs("2026-12-18", "07:30");
    expect(parsed).not.toBeNull();
    expect(formatLocalDateInputValue(parsed!)).toBe("2026-12-18");
    expect(formatLocalTimeInputValue(parsed!)).toBe("07:30");

    expect(parseLocalDateAndTimeInputs("2026-02-31", "08:00")).toBeNull();
    expect(parseLocalDateAndTimeInputs("", "08:00")).toBeNull();
    expect(parseLocalDateAndTimeInputs("2026-12-18", "25:00")).toBeNull();

    const now = new Date(2026, 11, 15, 10, 0, 0, 0);
    const defaultDate = defaultCustomPickerDate(now);
    expect(defaultDate.getDate()).toBe(16);
    expect(defaultDate.getHours()).toBe(8);

    const futureIso = new Date(2026, 11, 19, 14, 30, 0, 0).toISOString();
    const prefilled = defaultCustomPickerDate(now, futureIso);
    expect(prefilled.toISOString()).toBe(futureIso);
  });

  it("AC 69: formats scheduled times accurately in any time zone while keeping the stored UTC instant fixed", () => {
    // 2026-12-16T14:00:00.000Z is 8:00 AM in America/Chicago (UTC-6) and 9:00 AM in America/New_York (UTC-5)
    const sendAtIso = "2026-12-16T14:00:00.000Z";
    const now = new Date("2026-12-15T18:00:00.000Z");

    expect(formatScheduledTimeLabel(sendAtIso, now, "America/Chicago")).toBe(
      "tomorrow, 8:00 AM",
    );
    expect(formatScheduledChipTime(sendAtIso, now, "America/Chicago")).toBe(
      "Tomorrow, 8:00 AM",
    );
    expect(formatScheduledShortDate(sendAtIso, now, "America/Chicago")).toBe(
      "Tomorrow",
    );
    expect(formatScheduledBannerTime(sendAtIso, now, "America/Chicago")).toContain(
      "tomorrow, 8:00 AM",
    );
    expect(formatScheduledBannerTime(sendAtIso, now, "America/Chicago")).toContain(
      "Central",
    );

    // Same fixed UTC instant displayed after traveling to New York (UTC-5)
    expect(formatScheduledTimeLabel(sendAtIso, now, "America/New_York")).toBe(
      "tomorrow, 9:00 AM",
    );
    expect(formatScheduledClockTime(sendAtIso, "America/New_York")).toBe(
      "9:00 AM",
    );
    expect(formatUtcOffsetLabel(new Date(sendAtIso), "America/Chicago")).toBe(
      "UTC\u22126",
    );
    expect(formatUtcOffsetLabel(new Date(sendAtIso), "UTC")).toBe("UTC");
    expect(formatUtcOffsetLabel(new Date(sendAtIso), "Asia/Kolkata")).toBe(
      "UTC+5:30",
    );

    // Today & next year formats
    const sameDayIso = "2026-12-16T00:00:00.000Z"; // 6:00 PM Dec 15 in Chicago
    expect(formatScheduledTimeLabel(sameDayIso, now, "America/Chicago")).toBe(
      "today, 6:00 PM",
    );
    expect(formatScheduledShortDate(sameDayIso, now, "America/Chicago")).toBe(
      "6:00 PM",
    );

    const nextYearIso = "2027-01-05T14:00:00.000Z";
    expect(formatScheduledTimeLabel(nextYearIso, now, "America/Chicago")).toBe(
      "Jan 5, 2027, 8:00 AM",
    );
    expect(formatScheduledShortDate(nextYearIso, now, "America/Chicago")).toBe(
      "Jan 5, 2027",
    );

    const tzDisplay = getDeviceTimeZoneDisplay(
      new Date(sendAtIso),
      "America/Chicago",
    );
    expect(tzDisplay.iana).toBe("America/Chicago");
    expect(tzDisplay.name).toContain("Central");
    expect(tzDisplay.utcOffset).toBe("UTC\u22126");
  });

  it("AC 69: useDeviceTimeZone() updates rendered output when the device timezone changes", async () => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;

    let mockTz = "America/Chicago";
    const RealDateTimeFormat = Intl.DateTimeFormat;
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (
      this: unknown,
      locales?: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions,
    ) {
      const effectiveOptions =
        options?.timeZone !== undefined
          ? options
          : { ...(options ?? {}), timeZone: mockTz };
      return new RealDateTimeFormat(locales, effectiveOptions);
    } as unknown as typeof Intl.DateTimeFormat);

    const fixedIso = "2026-12-16T14:00:00.000Z";
    const fixedNow = new Date("2026-12-15T18:00:00.000Z");

    function Probe() {
      const tz = useDeviceTimeZone();
      return createElement(
        "div",
        null,
        createElement("span", { "data-testid": "tz-name" }, tz.name),
        createElement(
          "span",
          { "data-testid": "tz-time" },
          formatScheduledTimeLabel(fixedIso, fixedNow, tz.iana),
        ),
      );
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(createElement(Probe));
      });
      expect(container.querySelector('[data-testid="tz-name"]')?.textContent).toContain(
        "Central",
      );
      expect(container.querySelector('[data-testid="tz-time"]')?.textContent).toBe(
        "tomorrow, 8:00 AM",
      );

      // Simulate device switching to America/New_York
      mockTz = "America/New_York";
      await act(async () => {
        notifyDeviceTimeZoneCheckForTest();
      });
      expect(container.querySelector('[data-testid="tz-name"]')?.textContent).toContain(
        "Eastern",
      );
      expect(container.querySelector('[data-testid="tz-time"]')?.textContent).toBe(
        "tomorrow, 9:00 AM",
      );
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });
});
