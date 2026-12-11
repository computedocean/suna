import { ScrollView } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { IOS_NATIVE_SELECT_AVAILABLE, IosNativeSelect } from '@/components/kortix/native-select';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue, type Option } from '@/components/ui/select';
import { haptics } from '@/lib/haptics';
import { OVERLAY_PORTAL_HOST } from '@/lib/ui/portal-hosts';

const FIELD_CLASS = 'h-11 rounded-xl border-0 bg-secondary px-4 shadow-none';

/** A pick-one form field. Use the iOS system menu where available; keep the
 * anchored, scrollable sheet dropdown on Android and older iOS binaries. */
export function SheetSelectField({
  label,
  selected,
  options,
  placeholder,
  emptyLabel,
  disabled = false,
  onChange,
}: {
  label: string;
  selected: Option;
  options: readonly NonNullable<Option>[];
  placeholder: string;
  emptyLabel?: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  const insets = useSafeAreaInsets();
  const change = (value: string) => {
    if (disabled || value === selected?.value || !options.some((option) => option.value === value)) return;
    haptics.selection();
    onChange(value);
  };
  const text = selected?.label ?? (disabled || options.length ? placeholder : emptyLabel ?? placeholder);

  if (IOS_NATIVE_SELECT_AVAILABLE && !disabled && options.length > 0) {
    return (
      <IosNativeSelect
        accessibilityLabel={label}
        value={selected?.value ?? ''}
        options={options}
        onChange={change}
        ios={{ kind: 'field', text }}
      />
    );
  }

  return (
    <Select
      value={selected}
      onValueChange={(option) => {
        if (option) change(option.value);
      }}>
      <SelectTrigger
        accessibilityLabel={label}
        accessibilityValue={{ text }}
        className={FIELD_CLASS}
        disabled={disabled || options.length === 0}>
        <SelectValue placeholder={text} className="min-w-0 flex-1 text-base" />
      </SelectTrigger>
      <SelectContent
        portalHost={OVERLAY_PORTAL_HOST}
        insets={{ top: insets.top, bottom: insets.bottom + 12, left: 16, right: 16 }}
        className="w-64">
        <ScrollView style={{ maxHeight: 320 }} keyboardShouldPersistTaps="handled">
          {options.map((option) => (
            <SelectItem key={option.value} {...option} />
          ))}
        </ScrollView>
      </SelectContent>
    </Select>
  );
}
