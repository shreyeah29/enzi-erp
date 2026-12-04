import {
  Alert,
  Button,
  Checkbox,
  Drawer,
  Group,
  NumberInput,
  PasswordInput,
  Select,
  Stack,
  Textarea,
  TextInput,
} from '@mantine/core';
import { useForm } from '@mantine/form';
import { useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useState } from 'react';
import type { ZodType } from 'zod';
import { isApiError } from '../api/client.js';
import { describeError } from './notify.js';

export type FormValues = Record<string, unknown>;

export interface FieldDef {
  name: string;
  label: string;
  kind?: 'text' | 'textarea' | 'number' | 'select' | 'checkbox' | 'date' | 'password';
  options?: { value: string; label: string }[];
  required?: boolean;
  description?: string;
  placeholder?: string;
  /** Upper-case text as it is typed (codes). */
  uppercase?: boolean;
  /** Hide the field depending on other values. */
  hidden?: (values: FormValues) => boolean;
  disabled?: boolean;
  min?: number;
  max?: number;
  /** Allow free search in selects. */
  searchable?: boolean;
}

/** Drop empty strings and nulls so optional API fields are omitted rather than sent blank. */
export function compact(values: FormValues): FormValues {
  const out: FormValues = {};
  for (const [k, v] of Object.entries(values)) {
    if (v === '' || v === null || v === undefined) continue;
    out[k] = typeof v === 'string' ? v.trim() : v;
  }
  return out;
}

/** Zod issues as a `{ field: message }` map for the form. */
export function zodErrors(schema: ZodType, values: FormValues): Record<string, string> {
  const r = schema.safeParse(values);
  if (r.success) return {};
  const out: Record<string, string> = {};
  for (const i of r.error.issues) {
    const k = String(i.path[0] ?? '');
    if (k && !out[k]) out[k] = i.message;
  }
  return out;
}

export interface FormDrawerProps {
  opened: boolean;
  onClose: () => void;
  title: string;
  fields: FieldDef[];
  initialValues: FormValues;
  /** Optional client-side schema; the API validates again. */
  schema?: ZodType;
  submitLabel?: string;
  /** Receives compacted values; reject with an ApiError to show its problem in the form. */
  onSubmit: (values: FormValues) => Promise<unknown>;
  /** Extra content above the fields. */
  intro?: ReactNode;
}

/** Create or edit form in a side drawer, driven by field definitions and an optional Zod schema. */
export function FormDrawer(props: FormDrawerProps) {
  const { opened, onClose, title, fields, schema, onSubmit } = props;
  const [problem, setProblem] = useState<unknown>(null);
  const queryClient = useQueryClient();
  const form = useForm<FormValues>({
    mode: 'controlled',
    initialValues: props.initialValues,
    validate: (values) => {
      const visible = fields.filter((f) => !f.hidden?.(values));
      const errs: Record<string, string> = schema ? zodErrors(schema, compact(values)) : {};
      for (const f of visible) {
        const v = values[f.name];
        if (f.required && (v === '' || v === null || v === undefined) && !errs[f.name])
          errs[f.name] = `${f.label} is required`;
      }
      // Only report errors on fields the user can see.
      const names = new Set(visible.map((f) => f.name));
      return Object.fromEntries(Object.entries(errs).filter(([k]) => names.has(k)));
    },
  });

  // Reset when (re)opened for a different record.
  const key = JSON.stringify(props.initialValues);
  useEffect(() => {
    if (opened) {
      form.setValues(props.initialValues);
      form.resetDirty(props.initialValues);
      form.clearErrors();
      setProblem(null);
    }
  }, [opened, key]);

  const submit = form.onSubmit(async (values) => {
    setProblem(null);
    const visible = new Set(fields.filter((f) => !f.hidden?.(values)).map((f) => f.name));
    const payload = compact(Object.fromEntries(Object.entries(values).filter(([k]) => visible.has(k))));
    try {
      await onSubmit(payload);
      onClose();
    } catch (e) {
      if (isApiError(e) && e.fieldErrors.length) {
        for (const fe of e.fieldErrors) if (visible.has(fe.field)) form.setFieldError(fe.field, fe.message);
      }
      // Optimistic-lock conflict: reload everything so the user edits the current version.
      if (isApiError(e) && e.code === 'STALE_ROW_VERSION') void queryClient.invalidateQueries();
      setProblem(e);
    }
  });

  const [busy, setBusy] = useState(false);
  const d = problem ? describeError(problem) : null;

  return (
    <Drawer opened={opened} onClose={onClose} title={title} position="right" size="md">
      <form
        onSubmit={async (e) => {
          setBusy(true);
          try {
            await submit(e);
          } finally {
            setBusy(false);
          }
        }}
        noValidate
      >
        <Stack gap="sm">
          {props.intro}
          {d && (
            <Alert color="red" title={d.code ? `${d.title} (${d.code})` : d.title} role="alert">
              {d.message || 'Fix the highlighted fields and try again.'}
            </Alert>
          )}
          {fields
            .filter((f) => !f.hidden?.(form.getValues()))
            .map((f, i) => (
              <Field
                key={f.name}
                f={f}
                inputProps={form.getInputProps(
                  f.name,
                  f.kind === 'checkbox' ? { type: 'checkbox' } : undefined,
                )}
                setValue={(v) => form.setFieldValue(f.name, v)}
                autoFocus={i === 0}
              />
            ))}
          <Group justify="flex-end" mt="sm">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" loading={busy}>
              {props.submitLabel ?? 'Save'}
            </Button>
          </Group>
        </Stack>
      </form>
    </Drawer>
  );
}

function Field({
  f,
  inputProps: props,
  setValue,
  autoFocus,
}: {
  f: FieldDef;
  inputProps: ReturnType<ReturnType<typeof useForm<FormValues>>['getInputProps']>;
  setValue: (v: unknown) => void;
  autoFocus: boolean;
}) {
  const common = {
    label: f.label,
    description: f.description,
    placeholder: f.placeholder,
    withAsterisk: f.required,
    disabled: f.disabled,
    'data-autofocus': autoFocus || undefined,
  };
  switch (f.kind) {
    case 'textarea':
      return <Textarea {...common} {...props} autosize minRows={2} />;
    case 'number':
      return <NumberInput {...common} {...props} min={f.min} max={f.max} />;
    case 'password':
      return <PasswordInput {...common} {...props} autoComplete="new-password" />;
    case 'select':
      return (
        <Select
          {...common}
          {...props}
          data={f.options ?? []}
          searchable={f.searchable ?? (f.options?.length ?? 0) > 8}
          clearable={!f.required}
          comboboxProps={{ withinPortal: true }}
        />
      );
    case 'checkbox':
      return <Checkbox label={f.label} description={f.description} disabled={f.disabled} {...props} />;
    case 'date':
      return <TextInput {...common} {...props} type="date" />;
    default:
      return (
        <TextInput
          {...common}
          {...props}
          onChange={(e) => {
            const v = f.uppercase ? e.currentTarget.value.toUpperCase() : e.currentTarget.value;
            setValue(v);
          }}
        />
      );
  }
}
