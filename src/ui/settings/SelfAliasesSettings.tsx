import { useState } from "react";
import { parseRecipientList } from "../compose/helpers";
import { readSelfAliases, saveSelfAliases } from "../compose/selfAliases";

/** Aliases apply across connected accounts and are stored locally on this device. */
export function SelfAliasesSettings() {
  const [value, setValue] = useState(() => readSelfAliases().join(", "));
  const [savedCount, setSavedCount] = useState(() => readSelfAliases().length);
  const [status, setStatus] = useState<{ error: boolean; text: string } | null>(null);

  function save() {
    const parsed = parseRecipientList(value.replace(/[\r\n]+/g, ","));
    if (parsed.invalid.length) {
      setStatus({ error: true, text: `Invalid address: ${parsed.invalid.join(", ")}` });
      return;
    }
    const aliases = parsed.addresses.map((address) => address.email);
    try {
      saveSelfAliases(aliases);
      setValue(aliases.join(", "));
      setSavedCount(aliases.length);
      setStatus({ error: false, text: "Aliases saved." });
    } catch {
      setStatus({ error: true, text: "Could not save aliases on this device." });
    }
  }

  return (
    <details className="hearth-disclosure-card">
      <summary className="hearth-disclosure-summary">
        <span className="hearth-disclosure-main">
          <span className="hearth-disclosure-title">Your other email addresses</span>
          <span className="hearth-disclosure-meta hearth-tabular">
            {savedCount > 0 ? `${savedCount} saved · ` : ""}Stored on this Mac
          </span>
        </span>
        <span className="hearth-disclosure-end">
          <span className="hearth-disclosure-action">Manage</span>
          <span className="hearth-chevron" aria-hidden="true" />
        </span>
      </summary>
      <div className="hearth-disclosure-body">
        <p id="self-aliases-help" className="hearth-toggle-desc hearth-aliases-desc">
          Add addresses you own, separated by commas or new lines. Replies exclude
          these addresses across your connected accounts. Saved on this device.
        </p>
        <div className="hearth-config-field hearth-aliases-field">
          <label htmlFor="self-aliases" className="hearth-config-field-label">
            Your aliases
          </label>
          <textarea
            id="self-aliases"
            className="hearth-textarea hearth-mono"
            aria-describedby="self-aliases-help"
            placeholder="alias@example.com, team@example.com"
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
              setStatus(null);
            }}
            rows={3}
          />
        </div>
        <div className="hearth-aliases-actions">
          <button type="button" className="hearth-btn primary" onClick={save}>
            Save aliases
          </button>
        </div>
        {status && (
          <div
            role={status.error ? "alert" : "status"}
            className={`hearth-alert-banner ${status.error ? "red" : "green"} hearth-aliases-status`}
          >
            {status.text}
          </div>
        )}
      </div>
    </details>
  );
}
