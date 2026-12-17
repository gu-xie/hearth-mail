import { useCallback, useEffect, useMemo, useState } from "react";
import {
  hearthApi,
  SPACE_COLOR_PRESETS,
  type Account,
  type CreateSpaceRequest,
  type Space,
  type SpaceColorPreset,
  type UpdateSpaceRequest,
} from "../../contracts";
import { SPACE_COLOR_PRESET_LABELS } from "../inbox/inboxState";
import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { formatAccountShortcut, formatShortcut } from "../shared/platform";

export interface SpacesSettingsApi {
  listSpaces: () => Promise<Space[]>;
  createSpace: (req: CreateSpaceRequest) => Promise<Space>;
  updateSpace: (req: UpdateSpaceRequest) => Promise<Space>;
  deleteSpace: (spaceId: string) => Promise<void>;
}

export interface SpacesSettingsProps {
  accounts: readonly Account[];
  spaces?: readonly Space[];
  spacesApi?: SpacesSettingsApi;
  onSpacesChanged?: () => void;
}

const DEFAULT_SPACES_API: SpacesSettingsApi = {
  listSpaces: () => hearthApi.listSpaces(),
  createSpace: (req) => hearthApi.createSpace(req),
  updateSpace: (req) => hearthApi.updateSpace(req),
  deleteSpace: (spaceId) => hearthApi.deleteSpace(spaceId),
};

const MAX_SPACE_NAME_CHARS = 64;

function validateSpaceNameInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "Enter a name for this Space.";
  if (trimmed.toLowerCase() === "all") {
    return '"All" is reserved for the All view.';
  }
  if (trimmed.length > MAX_SPACE_NAME_CHARS) {
    return `Name must be ${MAX_SPACE_NAME_CHARS} characters or fewer.`;
  }
  return null;
}

function accountDisplayLabel(account: Account): string {
  return account.display_name?.trim() || account.email;
}

export function SpacesSettings({
  accounts,
  spaces: providedSpaces,
  spacesApi = DEFAULT_SPACES_API,
  onSpacesChanged,
}: SpacesSettingsProps) {
  const [spaces, setSpaces] = useState<Space[]>(() =>
    providedSpaces ? [...providedSpaces] : [],
  );
  const [loading, setLoading] = useState(providedSpaces === undefined);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Create form state
  const [creating, setCreating] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createColor, setCreateColor] = useState<SpaceColorPreset>("cobalt");
  const [createAccountIds, setCreateAccountIds] = useState<string[]>([]);

  // Edit form state (one Space edited at a time)
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editColor, setEditColor] = useState<SpaceColorPreset>("cobalt");
  const [editAccountIds, setEditAccountIds] = useState<string[]>([]);

  // Inline delete confirmation state
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    if (providedSpaces !== undefined) {
      setSpaces([...providedSpaces]);
      setLoading(false);
    }
  }, [providedSpaces]);

  const reloadSpaces = useCallback(async () => {
    try {
      const next = await spacesApi.listSpaces();
      setSpaces(next);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load Spaces.");
    } finally {
      setLoading(false);
    }
  }, [spacesApi]);

  useEffect(() => {
    if (providedSpaces !== undefined) return;
    void reloadSpaces();
  }, [providedSpaces, reloadSpaces]);

  const spaceNameByAccountId = useMemo(() => {
    const map = new Map<string, { spaceId: string; spaceName: string }>();
    for (const space of spaces) {
      for (const accId of space.account_ids ?? []) {
        map.set(accId, { spaceId: space.id, spaceName: space.name });
      }
    }
    for (const acc of accounts) {
      if (acc.space_id && !map.has(acc.id)) {
        const match = spaces.find((s) => s.id === acc.space_id);
        if (match) {
          map.set(acc.id, { spaceId: match.id, spaceName: match.name });
        }
      }
    }
    return map;
  }, [spaces, accounts]);

  const accountById = useMemo(() => {
    const map = new Map<string, Account>();
    for (const acc of accounts) map.set(acc.id, acc);
    return map;
  }, [accounts]);

  const toggleId = (list: string[], id: string): string[] =>
    list.includes(id) ? list.filter((item) => item !== id) : [...list, id];

  const startCreate = () => {
    setEditingId(null);
    setConfirmDeleteId(null);
    setCreateName("");
    const nextColor =
      SPACE_COLOR_PRESETS[spaces.length % SPACE_COLOR_PRESETS.length] ?? "cobalt";
    setCreateColor(nextColor);
    setCreateAccountIds([]);
    setError(null);
    setCreating(true);
  };

  const handleCreateSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const validationErr = validateSpaceNameInput(createName);
    if (validationErr) {
      setError(validationErr);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await spacesApi.createSpace({
        name: createName.trim(),
        color_preset: createColor,
        account_ids: createAccountIds,
      });
      setCreating(false);
      setCreateName("");
      setCreateAccountIds([]);
      await reloadSpaces();
      onSpacesChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create Space.");
    } finally {
      setBusy(false);
    }
  };

  const startEdit = (space: Space) => {
    setCreating(false);
    setConfirmDeleteId(null);
    setEditingId(space.id);
    setEditName(space.name);
    setEditColor(space.color_preset);
    const assigned = accounts
      .filter((acc) =>
        acc.space_id !== undefined
          ? acc.space_id === space.id
          : (space.account_ids ?? []).includes(acc.id),
      )
      .map((acc) => acc.id);
    setEditAccountIds(assigned);
    setError(null);
  };

  const handleEditSubmit = async (event: React.FormEvent, spaceId: string) => {
    event.preventDefault();
    const validationErr = validateSpaceNameInput(editName);
    if (validationErr) {
      setError(validationErr);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await spacesApi.updateSpace({
        id: spaceId,
        name: editName.trim(),
        color_preset: editColor,
        account_ids: editAccountIds,
      });
      setEditingId(null);
      await reloadSpaces();
      onSpacesChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update Space.");
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteConfirm = async (spaceId: string) => {
    setBusy(true);
    setError(null);
    try {
      await spacesApi.deleteSpace(spaceId);
      setConfirmDeleteId(null);
      if (editingId === spaceId) setEditingId(null);
      await reloadSpaces();
      onSpacesChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete Space.");
    } finally {
      setBusy(false);
    }
  };

  const renderColorPresets = (
    selected: SpaceColorPreset,
    onSelect: (preset: SpaceColorPreset) => void,
    testIdPrefix: string,
  ) => (
    <div
      className="spaces-color-grid"
      role="group"
      aria-label="Space color preset"
    >
      {SPACE_COLOR_PRESETS.map((preset) => (
        <button
          key={preset}
          type="button"
          className={`spaces-color-chip space-preset-${preset}`}
          aria-pressed={selected === preset}
          data-testid={`${testIdPrefix}-${preset}`}
          onClick={() => onSelect(preset)}
        >
          <span className="spaces-color-swatch" aria-hidden="true" />
          <span>{SPACE_COLOR_PRESET_LABELS[preset]}</span>
        </button>
      ))}
    </div>
  );

  const renderAccountCheckboxes = (
    selectedIds: string[],
    onToggle: (accountId: string) => void,
    currentSpaceId: string | null,
    testIdPrefix: string,
  ) => {
    if (accounts.length === 0) {
      return (
        <p className="spaces-empty-note">
          No connected accounts yet. You can create an empty Space now and assign
          accounts later.
        </p>
      );
    }
    return (
      <div className="spaces-account-list">
        {accounts.map((account) => {
          const checked = selectedIds.includes(account.id);
          const owner = spaceNameByAccountId.get(account.id);
          const inOtherSpace = owner && owner.spaceId !== currentSpaceId;
          return (
            <label key={account.id} className="spaces-account-row">
              <span className="spaces-account-main">
                <input
                  type="checkbox"
                  checked={checked}
                  data-testid={`${testIdPrefix}-account-${account.id}`}
                  onChange={() => onToggle(account.id)}
                />
                <span className="spaces-account-label">
                  {accountDisplayLabel(account)}
                </span>
                {account.display_name &&
                  account.display_name !== account.email && (
                    <span className="spaces-account-email">{account.email}</span>
                  )}
              </span>
              {inOtherSpace && (
                <span className="spaces-account-current">
                  {checked
                    ? `Moves from ${owner.spaceName}`
                    : `In ${owner.spaceName}`}
                </span>
              )}
            </label>
          );
        })}
      </div>
    );
  };

  return (
    <section
      className="hearth-section"
      aria-labelledby="settings-spaces-heading"
      data-setting-id="spaces-manage"
    >
      <div className="hearth-section-header">
        <div>
          <h2 id="settings-spaces-heading" className="hearth-section-title">
            Spaces
          </h2>
          <p className="hearth-section-desc">
            Group connected accounts into focused workspaces such as Personal or
            Work. Each account belongs to at most one Space. Deleting a Space
            unassigns its accounts and never deletes mail.
          </p>
        </div>
        {!creating && (
          <button
            type="button"
            className="hearth-btn primary"
            data-testid="spaces-new-btn"
            onClick={startCreate}
            disabled={busy}
          >
            New Space
          </button>
        )}
      </div>

      {error && (
        <div className="hearth-banner hearth-banner-error" role="alert">
          {error}
        </div>
      )}

      <div className="hearth-utility-card">
        <div className="hearth-utility-row">
          <div className="hearth-utility-main">
            <div className="hearth-utility-title">All</div>
            <div className="hearth-utility-desc">
              Always includes every connected account ({accounts.length}) and
              cannot be renamed or deleted. Press{" "}
              <KeyboardHint>{formatShortcut({ ctrl: true, key: "`" })}</KeyboardHint>{" "}
              in the inbox to cycle between All and your Spaces, or{" "}
              <KeyboardHint>{formatAccountShortcut(0)}</KeyboardHint> for the
              active Space&apos;s combined view.
            </div>
          </div>
          <span className="hearth-badge hearth-badge-neutral">System</span>
        </div>
      </div>

      {creating && (
        <form
          className="spaces-card"
          data-testid="spaces-create-form"
          onSubmit={(e) => void handleCreateSubmit(e)}
        >
          <div className="hearth-field">
            <label className="hearth-field-label" htmlFor="space-create-name">
              Space name
            </label>
            <input
              id="space-create-name"
              type="text"
              className="hearth-input"
              placeholder="e.g. Work, Personal, Side projects"
              maxLength={MAX_SPACE_NAME_CHARS}
              value={createName}
              onChange={(e) => setCreateName(e.target.value)}
              data-testid="spaces-create-name-input"
              autoFocus
            />
          </div>

          <div className="hearth-field">
            <span className="hearth-field-label">Color</span>
            {renderColorPresets(createColor, setCreateColor, "spaces-create-color")}
          </div>

          <div className="hearth-field">
            <span className="hearth-field-label">Assigned accounts</span>
            {renderAccountCheckboxes(
              createAccountIds,
              (id) => setCreateAccountIds((prev) => toggleId(prev, id)),
              null,
              "spaces-create",
            )}
          </div>

          <div
            className={`hearth-spaces-preview space-preset-${createColor}`}
            data-testid="spaces-live-preview"
          >
            <span className="hearth-spaces-preview-label">Sidebar preview</span>
            <span className="hearth-spaces-preview-chip">
              <span className="space-dot" aria-hidden="true" />
              <span className="hearth-spaces-preview-name">
                {createName.trim() || "Untitled Space"}
              </span>
            </span>
          </div>

          <div className="spaces-form-actions">
            <button
              type="button"
              className="hearth-btn"
              onClick={() => {
                setCreating(false);
                setError(null);
              }}
              disabled={busy}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="hearth-btn primary"
              data-testid="spaces-create-submit"
              disabled={busy}
            >
              Create Space
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <p className="hearth-status-line">Loading Spaces…</p>
      ) : spaces.length === 0 && !creating ? (
        <div className="hearth-utility-card" data-testid="spaces-empty-state">
          <div className="hearth-utility-row">
            <div className="hearth-utility-main">
              <div className="hearth-utility-title">No Spaces yet</div>
              <div className="hearth-utility-desc">
                Create a Space to separate accounts like Personal and Work. Until
                you create one, your sidebar and shortcuts stay unchanged.
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="spaces-list" data-testid="spaces-list">
          {spaces.map((space) => {
            const isEditing = editingId === space.id;
            const isConfirmingDelete = confirmDeleteId === space.id;
            const assignedAccounts = (space.account_ids ?? [])
              .map((id) => accountById.get(id))
              .filter((a): a is Account => Boolean(a));

            if (isEditing) {
              return (
                <form
                  key={space.id}
                  className={`spaces-card space-preset-${editColor}`}
                  data-testid={`spaces-edit-form-${space.id}`}
                  onSubmit={(e) => void handleEditSubmit(e, space.id)}
                >
                  <div className="hearth-field">
                    <label
                      className="hearth-field-label"
                      htmlFor={`space-edit-name-${space.id}`}
                    >
                      Space name
                    </label>
                    <input
                      id={`space-edit-name-${space.id}`}
                      type="text"
                      className="hearth-input"
                      maxLength={MAX_SPACE_NAME_CHARS}
                      value={editName}
                      onChange={(e) => setEditName(e.target.value)}
                      data-testid={`spaces-edit-name-${space.id}`}
                      autoFocus
                    />
                  </div>

                  <div className="hearth-field">
                    <span className="hearth-field-label">Color</span>
                    {renderColorPresets(
                      editColor,
                      setEditColor,
                      `spaces-edit-color-${space.id}`,
                    )}
                  </div>

                  <div className="hearth-field">
                    <span className="hearth-field-label">Assigned accounts</span>
                    {renderAccountCheckboxes(
                      editAccountIds,
                      (id) => setEditAccountIds((prev) => toggleId(prev, id)),
                      space.id,
                      `spaces-edit-${space.id}`,
                    )}
                  </div>

                  <div
                    className={`hearth-spaces-preview space-preset-${editColor}`}
                    data-testid={`spaces-edit-preview-${space.id}`}
                  >
                    <span className="hearth-spaces-preview-label">
                      Sidebar preview
                    </span>
                    <span className="hearth-spaces-preview-chip">
                      <span className="space-dot" aria-hidden="true" />
                      <span className="hearth-spaces-preview-name">
                        {editName.trim() || "Untitled Space"}
                      </span>
                    </span>
                  </div>

                  <div className="spaces-form-actions">
                    <button
                      type="button"
                      className="hearth-btn"
                      onClick={() => {
                        setEditingId(null);
                        setError(null);
                      }}
                      disabled={busy}
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      className="hearth-btn primary"
                      data-testid={`spaces-edit-save-${space.id}`}
                      disabled={busy}
                    >
                      Save Space
                    </button>
                  </div>
                </form>
              );
            }

            return (
              <div
                key={space.id}
                className={`spaces-card space-preset-${space.color_preset}`}
                data-testid={`spaces-card-${space.id}`}
              >
                <div className="spaces-card-header">
                  <div className="spaces-card-title">
                    <span className="space-dot" aria-hidden="true" />
                    <span className="spaces-card-title-name">{space.name}</span>
                    <span className="hearth-badge hearth-badge-neutral">
                      {assignedAccounts.length === 1
                        ? "1 account"
                        : `${assignedAccounts.length} accounts`}
                    </span>
                  </div>

                  <div className="spaces-card-actions">
                    {isConfirmingDelete ? (
                      <>
                        <button
                          type="button"
                          className="hearth-btn"
                          onClick={() => setConfirmDeleteId(null)}
                          disabled={busy}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          className="hearth-btn danger"
                          data-testid={`spaces-delete-confirm-${space.id}`}
                          onClick={() => void handleDeleteConfirm(space.id)}
                          disabled={busy}
                        >
                          Delete Space
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="hearth-btn"
                          data-testid={`spaces-edit-btn-${space.id}`}
                          onClick={() => startEdit(space)}
                          disabled={busy}
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          className="hearth-btn"
                          data-testid={`spaces-delete-btn-${space.id}`}
                          onClick={() => {
                            setEditingId(null);
                            setConfirmDeleteId(space.id);
                          }}
                          disabled={busy}
                        >
                          <Icon name="trash" size={14} />
                          <span>Delete</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {isConfirmingDelete ? (
                  <p className="hearth-utility-note">
                    Deleting &ldquo;{space.name}&rdquo; unassigns its accounts
                    and returns to All if active. No mail is deleted.
                  </p>
                ) : assignedAccounts.length > 0 ? (
                  <div className="spaces-assigned-chips">
                    {assignedAccounts.map((acc) => (
                      <span key={acc.id} className="spaces-assigned-chip">
                        {accountDisplayLabel(acc)}
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="spaces-empty-note">
                    No accounts assigned (unread count: 0).
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
