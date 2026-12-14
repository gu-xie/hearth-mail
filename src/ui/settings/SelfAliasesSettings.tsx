import { useState } from "react";
import { parseRecipientList } from "../compose/helpers";
import { readSelfAliases, saveSelfAliases } from "../compose/selfAliases";

/** Aliases apply across connected accounts and are stored locally on this device. */
export function SelfAliasesSettings() {
  const [value, setValue] = useState(() => readSelfAliases().join(", "));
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
      setStatus({ error: false, text: "Aliases saved." });
    } catch {
      setStatus({ error: true, text: "Could not save aliases on this device." });
    }
  }

  return (
    <div className="hearth-section-card">
      <div className="hearth-section-head">
        <span className="hearth-section-title">Your other email addresses</span>
        <span className="hearth-badge hearth-badge-neutral">Stored on this Mac</span>
      </div>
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
  );
}
