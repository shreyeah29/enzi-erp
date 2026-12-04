import { notifications } from '@mantine/notifications';
import { isApiError } from '../api/client.js';

/** Human text for an error; API problems show their title and stable code (spec §12.1 "no dead ends"). */
export function describeError(e: unknown): { title: string; code: string | null; message: string } {
  if (isApiError(e)) {
    const fields = e.fieldErrors.map((f) => `${f.field || 'request'}: ${f.message}`).join('; ');
    let message = fields;
    if (e.code === 'STALE_ROW_VERSION')
      message =
        'Someone else changed this record. The data was reloaded: open the record again and redo your change.';
    else if (!message && e.detail && !e.details) message = e.detail;
    return { title: e.title, code: e.code, message };
  }
  if (e instanceof Error) return { title: e.message, code: null, message: '' };
  return { title: 'Something went wrong', code: null, message: '' };
}

/** Error toast with the problem `title` and `code`. */
export function notifyError(e: unknown) {
  const d = describeError(e);
  notifications.show({
    color: 'red',
    title: d.code ? `${d.title} (${d.code})` : d.title,
    message: d.message || 'The request was not completed.',
    autoClose: 8000,
  });
}

export function notifySuccess(message: string, title = 'Saved') {
  notifications.show({ color: 'green', title, message, autoClose: 4000 });
}
