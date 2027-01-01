type SettingsChoiceProps<T extends string> = {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
  disabled?: boolean;
};

/** Appearance uses a common segmented selector for live, mutually exclusive display choices. */
export default function SettingsChoice<T extends string>({
  value, options, onChange, label, disabled,
}: SettingsChoiceProps<T>) {
  return (
    <div className="settings-options" role="group" aria-label={label} data-size={options.length}>
      {options.map((option) => (
        <button
          key={option.value} type="button" disabled={disabled}
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
