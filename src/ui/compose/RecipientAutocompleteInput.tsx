import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ClipboardEvent,
  type FocusEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { hearthApi } from "../../contracts/commands";
import type {
  Account,
  ContactSearchRequest,
  ContactSuggestion,
} from "../../contracts/types";
import { Icon } from "../shared/Icon";
import {
  formatEmailAddresses,
  parseRecipientChips,
  parseRecipientList,
  type RecipientChipItem,
} from "./helpers";

const MAX_SUGGESTIONS = 8;
const PASTE_DELIMITER_PATTERN = /[,;\r\n\t]/;

export interface RecipientAutocompleteInputProps {
  id: string;
  inputRef?: RefObject<HTMLInputElement | null>;
  value: string;
  onChange: (nextValue: string) => void;
  fromAccountId: string;
  accounts?: Account[];
  selfAliases?: string[];
  disabled?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  onSearchContacts?: (req: ContactSearchRequest) => Promise<ContactSuggestion[]>;
  onForgetContact?: (email: string) => Promise<boolean>;
}

function serializeRecipients(
  chips: RecipientChipItem[],
  inputText: string,
): string {
  const parts = chips.map((chip) => chip.raw);
  const trimmed = inputText.trim();
  if (trimmed.length > 0) {
    parts.push(trimmed);
  }
  return parts.join(", ");
}

function appendRawTokensToChips(
  existingChips: RecipientChipItem[],
  rawText: string,
): RecipientChipItem[] {
  const parsed = parseRecipientChips(rawText);
  if (parsed.length === 0) return existingChips;
  const existingValidEmails = new Set(
    existingChips
      .filter((chip) => chip.valid && chip.email)
      .map((chip) => chip.email!.toLowerCase()),
  );
  const merged = [...existingChips];
  for (const chip of parsed) {
    if (chip.valid && chip.email) {
      const key = chip.email.toLowerCase();
      if (existingValidEmails.has(key)) continue;
      existingValidEmails.add(key);
    }
    merged.push(chip);
  }
  return merged;
}

function hasUnclosedDoubleQuote(text: string): boolean {
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"' && text[i - 1] !== "\\") {
      inQuotes = !inQuotes;
    }
  }
  return inQuotes;
}

function resolveSourceAccountLabel(
  suggestion: ContactSuggestion,
  fromAccountId: string,
  accounts: Account[],
): string | null {
  const primaryId = suggestion.primary_account_id?.trim() ?? "";
  if (!primaryId) {
    return suggestion.source === "contacts" ? "macOS Contacts" : null;
  }
  if (fromAccountId && primaryId === fromAccountId) {
    return null;
  }
  const matched = accounts.find((acct) => acct.id === primaryId);
  if (matched) {
    const displayName = matched.display_name?.trim();
    return displayName ? `${displayName} · ${matched.email}` : matched.email;
  }
  const primaryEmail = suggestion.primary_account_email?.trim();
  if (primaryEmail) {
    return primaryEmail;
  }
  if (suggestion.source === "contacts") {
    return "macOS Contacts";
  }
  return primaryId;
}

export function RecipientAutocompleteInput({
  id,
  inputRef,
  value,
  onChange,
  fromAccountId,
  accounts = [],
  selfAliases = [],
  disabled = false,
  placeholder,
  ariaLabel,
  onSearchContacts,
  onForgetContact,
}: RecipientAutocompleteInputProps) {
  const listboxId = useId();
  const [chips, setChips] = useState<RecipientChipItem[]>(() =>
    parseRecipientChips(value),
  );
  const [inputText, setInputText] = useState("");
  const [selectedChipIndex, setSelectedChipIndex] = useState<number | null>(
    null,
  );
  const [suggestions, setSuggestions] = useState<ContactSuggestion[]>([]);
  const [isOpen, setIsOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const localInputRef = useRef<HTMLInputElement | null>(null);
  const lastEmittedValueRef = useRef(value);
  const searchSeqRef = useRef(0);
  const forgottenEmailsRef = useRef<Set<string>>(new Set());
  const chipsRef = useRef(chips);
  chipsRef.current = chips;

  const setMergedInputRef = useCallback(
    (node: HTMLInputElement | null) => {
      localInputRef.current = node;
      if (inputRef) {
        (inputRef as { current: HTMLInputElement | null }).current = node;
      }
    },
    [inputRef],
  );

  // Sync when the controlled `value` changes externally (e.g. reply mode switch, draft hydrate, send/discard reset).
  useEffect(() => {
    if (value === lastEmittedValueRef.current) return;
    lastEmittedValueRef.current = value;
    searchSeqRef.current++;
    setChips(parseRecipientChips(value));
    setInputText("");
    setSelectedChipIndex(null);
    setSuggestions([]);
    setIsOpen(false);
    setActiveIndex(-1);
  }, [value]);

  // Close stale suggestions if the field is disabled or the From account changes.
  useEffect(() => {
    if (disabled) {
      searchSeqRef.current++;
      setSuggestions([]);
      setIsOpen(false);
      setActiveIndex(-1);
      setSelectedChipIndex(null);
    }
  }, [disabled]);

  const prevFromAccountRef = useRef(fromAccountId);
  useEffect(() => {
    if (prevFromAccountRef.current === fromAccountId) return;
    prevFromAccountRef.current = fromAccountId;
    searchSeqRef.current++;
    setSuggestions([]);
    setIsOpen(false);
    setActiveIndex(-1);
  }, [fromAccountId]);

  const closeSuggestions = useCallback(() => {
    searchSeqRef.current++;
    setIsOpen(false);
    setActiveIndex(-1);
  }, []);

  const emitChange = useCallback(
    (nextChips: RecipientChipItem[], nextInputText: string) => {
      const serialized = serializeRecipients(nextChips, nextInputText);
      lastEmittedValueRef.current = serialized;
      setChips(nextChips);
      setInputText(nextInputText);
      onChange(serialized);
    },
    [onChange],
  );

  const runSearch = useCallback(
    (rawQuery: string) => {
      const query = rawQuery.trim();
      const seq = ++searchSeqRef.current;
      if (query.length < 1 || disabled) {
        setSuggestions([]);
        setIsOpen(false);
        setActiveIndex(-1);
        return;
      }

      const searchFn =
        onSearchContacts ??
        (typeof hearthApi.searchContacts === "function"
          ? hearthApi.searchContacts
          : null);
      if (!searchFn) {
        setSuggestions([]);
        setIsOpen(false);
        setActiveIndex(-1);
        return;
      }

      const request: ContactSearchRequest = {
        query,
        from_account_id: fromAccountId,
        self_aliases: selfAliases.length > 0 ? selfAliases : undefined,
        limit: MAX_SUGGESTIONS,
      };

      void Promise.resolve()
        .then(() => searchFn(request))
        .then((results) => {
          if (seq !== searchSeqRef.current) return;
          const chippedEmails = new Set(
            chipsRef.current
              .filter((chip) => chip.valid && chip.email)
              .map((chip) => chip.email!.toLowerCase()),
          );
          const filtered = (Array.isArray(results) ? results : [])
            .filter((item) => {
              const norm = item.email?.trim().toLowerCase();
              if (!norm) return false;
              if (forgottenEmailsRef.current.has(norm)) return false;
              if (chippedEmails.has(norm)) return false;
              return true;
            })
            .slice(0, MAX_SUGGESTIONS);
          setSuggestions(filtered);
          setIsOpen(filtered.length > 0);
          // Never preselect a row until the user presses ArrowDown (Gu's Decision 1).
          setActiveIndex(-1);
        })
        .catch(() => {
          if (seq !== searchSeqRef.current) return;
          setSuggestions([]);
          setIsOpen(false);
          setActiveIndex(-1);
        });
    },
    [disabled, fromAccountId, onSearchContacts, selfAliases],
  );

  const acceptSuggestion = useCallback(
    (suggestion: ContactSuggestion) => {
      const displayName = suggestion.display_name?.trim() || null;
      const formatted = formatEmailAddresses([
        displayName
          ? { name: displayName, email: suggestion.email }
          : { email: suggestion.email },
      ]);
      const nextChips = appendRawTokensToChips(chips, formatted);
      closeSuggestions();
      setSuggestions([]);
      setSelectedChipIndex(null);
      emitChange(nextChips, "");
      localInputRef.current?.focus();
    },
    [chips, closeSuggestions, emitChange],
  );

  const commitCurrentInput = useCallback(() => {
    const trimmed = inputText.trim();
    closeSuggestions();
    setSuggestions([]);
    setSelectedChipIndex(null);
    if (!trimmed) return;
    const nextChips = appendRawTokensToChips(chips, trimmed);
    emitChange(nextChips, "");
  }, [chips, closeSuggestions, emitChange, inputText]);

  const handleForgetSuggestion = useCallback(
    async (suggestion: ContactSuggestion) => {
      const normEmail = suggestion.email.trim().toLowerCase();
      forgottenEmailsRef.current.add(normEmail);
      setSuggestions((prev) => {
        const next = prev.filter(
          (item) => item.email.trim().toLowerCase() !== normEmail,
        );
        if (next.length === 0) {
          setIsOpen(false);
        }
        return next;
      });
      setActiveIndex(-1);
      try {
        const forgetFn =
          onForgetContact ??
          (typeof hearthApi.forgetContact === "function"
            ? hearthApi.forgetContact
            : null);
        if (forgetFn) {
          await forgetFn(suggestion.email);
        }
      } catch {
        // Privacy invariant (AC 10): never log email addresses to console.
      }
      localInputRef.current?.focus();
    },
    [onForgetContact],
  );

  const handleChipClick = useCallback(
    (index: number) => {
      if (disabled) return;
      const target = chips[index];
      if (!target) return;
      const baseChips = inputText.trim()
        ? appendRawTokensToChips(chips, inputText.trim())
        : chips;
      const nextChips = baseChips.filter((_, i) => i !== index);
      closeSuggestions();
      setSuggestions([]);
      setSelectedChipIndex(null);
      emitChange(nextChips, target.raw);
      const input = localInputRef.current;
      if (input) {
        input.focus();
        requestAnimationFrame(() => {
          const el = localInputRef.current;
          if (el) {
            el.setSelectionRange(target.raw.length, target.raw.length);
          }
        });
      }
    },
    [chips, closeSuggestions, disabled, emitChange, inputText],
  );

  const handleRemoveChip = useCallback(
    (index: number) => {
      if (disabled) return;
      const nextChips = chips.filter((_, i) => i !== index);
      setSelectedChipIndex(null);
      emitChange(nextChips, inputText);
      localInputRef.current?.focus();
    },
    [chips, disabled, emitChange, inputText],
  );

  const handleInputChange = useCallback(
    (nextText: string) => {
      setSelectedChipIndex(null);
      emitChange(chips, nextText);
      runSearch(nextText);
    },
    [chips, emitChange, runSearch],
  );

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLInputElement>) => {
      if (disabled) return;
      const pasted = event.clipboardData?.getData("text/plain") ?? "";
      if (!pasted) return;

      const hasDelimiter = PASTE_DELIMITER_PATTERN.test(pasted);
      const hasSingleValidOnEmpty =
        inputText.trim().length === 0 &&
        parseRecipientList(pasted).addresses.length > 0;

      if (!hasDelimiter && !hasSingleValidOnEmpty) {
        return;
      }

      event.preventDefault();
      const input = event.currentTarget;
      const start = input.selectionStart ?? inputText.length;
      const end = input.selectionEnd ?? inputText.length;
      const combined = inputText.slice(0, start) + pasted + inputText.slice(end);
      const nextChips = appendRawTokensToChips(chips, combined);
      closeSuggestions();
      setSuggestions([]);
      setSelectedChipIndex(null);
      emitChange(nextChips, "");
    },
    [chips, closeSuggestions, disabled, emitChange, inputText],
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (disabled || event.nativeEvent.isComposing) return;

      const listVisible = isOpen && suggestions.length > 0;

      if (event.key === "ArrowDown") {
        if (listVisible) {
          event.preventDefault();
          setActiveIndex((prev) =>
            prev < 0 ? 0 : (prev + 1) % suggestions.length,
          );
        } else if (suggestions.length > 0 && inputText.trim().length > 0) {
          event.preventDefault();
          setIsOpen(true);
          setActiveIndex(0);
        }
        return;
      }

      if (event.key === "ArrowUp") {
        if (listVisible) {
          event.preventDefault();
          setActiveIndex((prev) =>
            prev <= 0 ? suggestions.length - 1 : prev - 1,
          );
        }
        return;
      }

      if (
        event.shiftKey &&
        (event.key === "Delete" || event.key === "Backspace") &&
        listVisible &&
        activeIndex >= 0 &&
        activeIndex < suggestions.length
      ) {
        event.preventDefault();
        event.stopPropagation();
        void handleForgetSuggestion(suggestions[activeIndex]);
        return;
      }

      if (event.key === "Escape") {
        if (listVisible) {
          event.preventDefault();
          event.stopPropagation();
          setIsOpen(false);
          setActiveIndex(-1);
          return;
        }
        if (selectedChipIndex !== null) {
          event.preventDefault();
          event.stopPropagation();
          setSelectedChipIndex(null);
          return;
        }
        return;
      }

      if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) {
        if (listVisible && activeIndex >= 0 && activeIndex < suggestions.length) {
          event.preventDefault();
          acceptSuggestion(suggestions[activeIndex]);
          return;
        }
        // Gu's Decision 1: Enter with no row highlighted keeps/commits exact typed text.
        if (inputText.trim().length > 0) {
          event.preventDefault();
          commitCurrentInput();
          return;
        }
        if (listVisible) {
          event.preventDefault();
          closeSuggestions();
        }
        return;
      }

      if (event.key === "Tab") {
        if (
          !event.shiftKey &&
          listVisible &&
          activeIndex >= 0 &&
          activeIndex < suggestions.length
        ) {
          event.preventDefault();
          acceptSuggestion(suggestions[activeIndex]);
          return;
        }
        // List closed or open with no highlighted row: do NOT pick row 0, allow normal focus traversal.
        if (listVisible) {
          closeSuggestions();
        }
        if (inputText.trim().length > 0) {
          commitCurrentInput();
        }
        return;
      }

      if (
        (event.key === "," || event.key === ";") &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !hasUnclosedDoubleQuote(inputText)
      ) {
        event.preventDefault();
        if (listVisible && activeIndex >= 0 && activeIndex < suggestions.length) {
          acceptSuggestion(suggestions[activeIndex]);
        } else if (inputText.trim().length > 0) {
          commitCurrentInput();
        }
        return;
      }

      if (event.key === "Backspace" && !event.shiftKey && inputText === "") {
        if (chips.length === 0) return;
        event.preventDefault();
        const lastIndex = chips.length - 1;
        if (selectedChipIndex === lastIndex) {
          const nextChips = chips.slice(0, lastIndex);
          setSelectedChipIndex(null);
          emitChange(nextChips, "");
        } else {
          setSelectedChipIndex(lastIndex);
        }
        return;
      }

      if (
        event.key === "Delete" &&
        !event.shiftKey &&
        selectedChipIndex !== null
      ) {
        event.preventDefault();
        const nextChips = chips.filter((_, i) => i !== selectedChipIndex);
        setSelectedChipIndex(null);
        emitChange(nextChips, inputText);
        return;
      }

      if (selectedChipIndex !== null) {
        setSelectedChipIndex(null);
      }
    },
    [
      acceptSuggestion,
      activeIndex,
      chips,
      closeSuggestions,
      commitCurrentInput,
      disabled,
      emitChange,
      handleForgetSuggestion,
      inputText,
      isOpen,
      selectedChipIndex,
      suggestions,
    ],
  );

  const handleBlur = useCallback(
    (event: FocusEvent<HTMLInputElement>) => {
      if (containerRef.current?.contains(event.relatedTarget as Node | null)) {
        return;
      }
      setSelectedChipIndex(null);
      if (inputText.trim().length > 0) {
        commitCurrentInput();
      } else if (isOpen) {
        closeSuggestions();
      }
    },
    [closeSuggestions, commitCurrentInput, inputText, isOpen],
  );

  const listVisible = isOpen && suggestions.length > 0;
  const activeOptionId =
    listVisible && activeIndex >= 0
      ? `${listboxId}-option-${activeIndex}`
      : undefined;

  return (
    <div
      ref={containerRef}
      className="recipient-field"
      data-recipient-value={value}
    >
      <div
        className="recipient-field-box"
        onClick={(e) => {
          if (disabled) return;
          if ((e.target as HTMLElement).closest("button")) return;
          localInputRef.current?.focus();
        }}
      >
        {chips.map((chip, index) => {
          const isSelected = selectedChipIndex === index;
          return (
            <span
              key={`${chip.raw}-${index}`}
              className={`recipient-chip${!chip.valid ? " is-invalid" : ""}${
                isSelected ? " is-selected" : ""
              }`}
              data-recipient-chip="true"
              data-recipient-raw={chip.raw}
              data-recipient-email={chip.email ?? ""}
              data-valid={chip.valid ? "true" : "false"}
              data-selected={isSelected ? "true" : "false"}
              aria-invalid={!chip.valid ? "true" : undefined}
              title={
                chip.valid ? chip.raw : `Invalid recipient: ${chip.raw}`
              }
            >
              <button
                type="button"
                className="recipient-chip-label"
                disabled={disabled}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => handleChipClick(index)}
              >
                {!chip.valid && (
                  <span className="recipient-chip-warning" aria-hidden="true">
                    <Icon name="warning" size={14} />
                  </span>
                )}
                <span className="recipient-chip-text">{chip.displayLabel}</span>
              </button>
              <button
                type="button"
                className="recipient-chip-remove"
                aria-label={`Remove ${chip.raw}`}
                disabled={disabled}
                onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => {
                  e.stopPropagation();
                  handleRemoveChip(index);
                }}
              >
                <span aria-hidden="true">×</span>
              </button>
            </span>
          );
        })}

        <input
          ref={setMergedInputRef}
          id={id}
          type="text"
          className="form-input form-input-mono recipient-field-input"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={listVisible}
          aria-controls={listVisible ? listboxId : undefined}
          aria-activedescendant={activeOptionId}
          aria-label={ariaLabel}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          placeholder={chips.length === 0 ? placeholder : ""}
          value={inputText}
          onChange={(e) => handleInputChange(e.target.value)}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onBlur={handleBlur}
        />
      </div>

      {listVisible && (
        <div
          id={listboxId}
          role="listbox"
          className="recipient-suggestions"
          aria-label="Recipient suggestions"
        >
          {suggestions.map((suggestion, index) => {
            const isActive = index === activeIndex;
            const displayName = suggestion.display_name?.trim() || "";
            const sourceLabel = resolveSourceAccountLabel(
              suggestion,
              fromAccountId,
              accounts,
            );
            return (
              <div
                key={`${suggestion.email}-${suggestion.primary_account_id}`}
                id={`${listboxId}-option-${index}`}
                role="option"
                aria-selected={isActive}
                data-active={isActive ? "true" : "false"}
                className={`recipient-suggestion-row${isActive ? " is-active" : ""}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => acceptSuggestion(suggestion)}
              >
                <div className="recipient-suggestion-main">
                  {displayName ? (
                    <>
                      <div className="recipient-suggestion-header">
                        <span className="recipient-suggestion-name">
                          {displayName}
                        </span>
                        {sourceLabel && (
                          <span
                            className="recipient-suggestion-account"
                            title={sourceLabel}
                          >
                            {sourceLabel}
                          </span>
                        )}
                      </div>
                      <span className="recipient-suggestion-email">
                        {suggestion.email}
                      </span>
                    </>
                  ) : (
                    <div className="recipient-suggestion-header">
                      <span className="recipient-suggestion-email is-primary">
                        {suggestion.email}
                      </span>
                      {sourceLabel && (
                        <span
                          className="recipient-suggestion-account"
                          title={sourceLabel}
                        >
                          {sourceLabel}
                        </span>
                      )}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  className="recipient-suggestion-forget"
                  aria-label={`Forget ${suggestion.email}`}
                  title="Forget this address (Shift+Delete)"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleForgetSuggestion(suggestion);
                  }}
                >
                  Forget
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
