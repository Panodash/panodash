import { useId } from 'react';
import type { ConfigField } from '@panodash/widget-sdk';

/**
 * Renders a connector's or stream's declarative config schema as accessible
 * form fields. Links helper text via aria-describedby and turns off
 * autocorrect/spellcheck on identifier and URL fields.
 */
export function ConfigForm({
  fields,
  values,
  onChange,
}: {
  fields: ConfigField[];
  values: Record<string, unknown>;
  onChange: (key: string, value: unknown) => void;
}) {
  const prefix = useId();
  const visible = fields.filter(
    (f) => !f.visibleWhen || String(values[f.visibleWhen.key] ?? '') === f.visibleWhen.equals,
  );
  return (
    <>
      {visible.map((field) => {
        const raw = values[field.key];
        const fieldId = `${prefix}-${field.key}`;
        const helpId = field.help ? `${fieldId}-help` : undefined;
        const common = {
          id: fieldId,
          name: field.key,
          required: field.required,
          placeholder: field.placeholder,
          'aria-describedby': helpId,
        };

        if (field.type === 'checkbox') {
          return (
            <div className="form-field form-field-checkbox" key={field.key}>
              <div className="checkbox-row">
                <input
                  id={fieldId}
                  name={field.key}
                  type="checkbox"
                  checked={Boolean(raw)}
                  aria-describedby={helpId}
                  onChange={(e) => onChange(field.key, e.target.checked)}
                />
                <label htmlFor={fieldId}>{field.label}</label>
              </div>
              {field.help && (
                <p id={helpId} className="form-help">
                  {field.help}
                </p>
              )}
            </div>
          );
        }

        let control;
        switch (field.type) {
          case 'textarea':
            control = (
              <textarea
                {...common}
                rows={3}
                value={String(raw ?? '')}
                spellCheck={false}
                onChange={(e) => onChange(field.key, e.target.value)}
              />
            );
            break;
          case 'select':
            control = (
              <select
                {...common}
                value={String(raw ?? '')}
                onChange={(e) => onChange(field.key, e.target.value)}
              >
                {field.options.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            );
            break;
          case 'number':
            control = (
              <input
                {...common}
                type="number"
                min={field.min}
                max={field.max}
                step={field.step}
                value={raw === undefined || raw === '' ? '' : Number(raw)}
                onChange={(e) =>
                  onChange(field.key, e.target.value === '' ? '' : Number(e.target.value))
                }
              />
            );
            break;
          default:
            control = (
              <input
                {...common}
                type={field.type === 'password' ? 'password' : field.type === 'url' ? 'url' : 'text'}
                value={String(raw ?? '')}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                onChange={(e) => onChange(field.key, e.target.value)}
              />
            );
        }

        return (
          <div className="form-field" key={field.key}>
            <label htmlFor={fieldId}>
              {field.label}
              {field.required && <span className="req-mark" aria-hidden="true"> *</span>}
            </label>
            {control}
            {field.help && (
              <p id={helpId} className="form-help">
                {field.help}
              </p>
            )}
          </div>
        );
      })}
    </>
  );
}
