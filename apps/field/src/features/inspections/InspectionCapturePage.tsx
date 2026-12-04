import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Card,
  Group,
  SegmentedControl,
  Stack,
  Text,
  Textarea,
  TextInput,
  Title,
} from '@mantine/core';
import { IconMinus, IconPlus } from '@tabler/icons-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import type { DefectClass, DefectType, InspectionDetail, MeasurementResult } from '../../api/types.js';
import { useIdempotentAction } from '../../api/useIdempotentAction.js';
import { ActionError, fmtDate, QueryState, StatusBadge } from '../../components/ui.js';
import { PhotoCapture } from '../../components/PhotoCapture.js';
import {
  cellKey,
  classTotals,
  clearDraft,
  draftFromDetail,
  draftPieces,
  type InspectionDraft,
  loadDraft,
  type MeasurementSheet,
  previewFailedClasses,
  saveDraft,
  submitBody,
  tallyKey,
} from '../../drafts/inspectionDraft.js';

const CLASS_LABEL: Record<DefectClass, string> = { critical: 'Critical', major: 'Major', minor: 'Minor' };
const EDITABLE = ['planned', 'in_progress'];

/** UI-09 Inspection capture (spec §12.3): lot, computed sample size, defect tally, measurement grid, photos, submit. */
export function InspectionCapturePage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const api = useApi();
  const detail = useQuery({ queryKey: ['qa', 'inspection', id], queryFn: () => api.qa.get(id) });
  return (
    <QueryState q={detail}>
      {(d) => (EDITABLE.includes(d.status) ? <Capture detail={d} /> : <ResultView detail={d} />)}
    </QueryState>
  );
}

function Header({ d }: { d: InspectionDetail }) {
  return (
    <Card withBorder padding="sm">
      <Group justify="space-between" wrap="nowrap">
        <Title order={1} fz="h3">
          {d.inspectionNo}
        </Title>
        <StatusBadge status={d.status} />
      </Group>
      <Text fz="sm" c="dimmed">
        {d.inspectionType.replace('_', '-')} inspection · scheduled {fmtDate(d.scheduledOn)}
      </Text>
      <Group gap="lg" mt="xs">
        <Stat label="Lot qty" value={d.lotQty} />
        <Stat label="Sample size" value={`${d.sampleSize} (code ${d.codeLetter})`} />
      </Group>
      <Text fz="xs" c="dimmed" mt={4}>
        Fail at: critical &gt; {d.acceptCritical} · major ≥ {d.rejectMajor} · minor ≥ {d.rejectMinor}
      </Text>
    </Card>
  );
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div>
      <Text fz="xs" c="dimmed">
        {label}
      </Text>
      <Text fw={600}>{value}</Text>
    </div>
  );
}

function Capture({ detail }: { detail: InspectionDetail }) {
  const api = useApi();
  const qc = useQueryClient();
  const id = detail.id;
  const types = useQuery({ queryKey: ['qa', 'defect-types'], queryFn: () => api.qa.defectTypes() });

  // ----- draft: loaded from the phone, else seeded from the server; saved on every change -----
  const [draft, setDraft] = useState<InspectionDraft>(() => loadDraft(id) ?? draftFromDetail(detail));
  const draftRef = useRef(draft);
  const [storageFailed, setStorageFailed] = useState(false);
  const commit = useCallback((next: InspectionDraft) => {
    draftRef.current = next;
    setStorageFailed(!saveDraft(next));
    setDraft(next);
  }, []);
  const update = useCallback(
    (fn: (d: InspectionDraft) => InspectionDraft) => commit(fn(draftRef.current)),
    [commit],
  );
  // Make sure a draft exists on the phone as soon as capture opens.
  useEffect(() => {
    if (!loadDraft(id)) commit(draftRef.current);
  }, [id, commit]);

  const setDetail = (d: InspectionDetail) => qc.setQueryData(['qa', 'inspection', id], d);

  const start = useIdempotentAction((key: string) => api.qa.start(id, key));
  const checkMeasurements = useIdempotentAction((key: string) =>
    api.qa.setMeasurements(id, draftPieces(draftRef.current), key),
  );
  const submit = useIdempotentAction((key: string) => api.qa.submit(id, submitBody(draftRef.current), key), {
    get: () => draftRef.current.submitKey,
    set: (k) => update((d) => ({ ...d, submitKey: k })),
  });

  const totals = classTotals(draft);
  const preview = previewFailedClasses(totals, detail);

  const onSubmit = async () => {
    try {
      const out = await submit.run();
      clearDraft(id);
      setDetail(out);
      void qc.invalidateQueries({ queryKey: ['qa', 'inspections'] });
    } catch {
      // shown inline; the draft and its submit key stay for the retry
    }
  };

  return (
    <Stack>
      <Header d={detail} />
      {detail.status === 'planned' && (
        <Button
          size="md"
          loading={start.busy}
          onClick={() =>
            void start
              .run()
              .then(setDetail)
              .catch(() => undefined)
          }
        >
          Start inspection
        </Button>
      )}
      <ActionError error={start.error} />
      {storageFailed && (
        <Alert color="red" role="alert">
          This phone could not save the draft (storage full). Submit while online to avoid losing work.
        </Alert>
      )}

      <Card withBorder padding="sm">
        <TextInput
          label="Units inspected"
          description={`At least the sample size (${detail.sampleSize}), at most the lot (${detail.lotQty})`}
          inputMode="numeric"
          value={draft.sampleInspected ?? ''}
          onChange={(e) => {
            const v = e.currentTarget.value.replace(/\D/g, '');
            update((d) => ({ ...d, sampleInspected: v ? Number(v) : null }));
          }}
        />
      </Card>

      <Card withBorder padding="sm">
        <Title order={2} fz="h4" mb="xs">
          Defect tally
        </Title>
        <QueryState q={types}>
          {(list) => (
            <Stack gap="xs">
              {list
                .filter((t) => !t.isMeasurement && t.status === 'active')
                .map((t) => (
                  <TallyRow
                    key={t.code}
                    type={t}
                    tally={draft.tally}
                    onChange={(cls, delta) =>
                      update((d) => {
                        const k = tallyKey(t.code, cls);
                        const n = Math.max(0, (d.tally[k] ?? 0) + delta);
                        const tally = { ...d.tally, [k]: n };
                        if (!n) delete tally[k];
                        return { ...d, tally };
                      })
                    }
                  />
                ))}
            </Stack>
          )}
        </QueryState>
        <Group mt="sm" gap="xs" data-testid="tally-totals">
          {(['critical', 'major', 'minor'] as const).map((c) => (
            <Badge key={c} color={preview.includes(c) ? 'red' : 'gray'} variant="light" size="lg">
              {CLASS_LABEL[c]} {totals[c]}
            </Badge>
          ))}
        </Group>
        <Text fz="sm" mt="xs" data-testid="result-preview">
          Preview:{' '}
          <b>
            {preview.length
              ? `FAIL (${preview.map((c) => CLASS_LABEL[c].toLowerCase()).join(', ')})`
              : 'PASS'}
          </b>
          . Measurement defects are added by the server when you check measurements or submit.
        </Text>
      </Card>

      <Card withBorder padding="sm">
        <Title order={2} fz="h4" mb="xs">
          Measurements
        </Title>
        {draft.sheets.length === 0 ? (
          <Text c="dimmed" fz="sm">
            No size lines to measure in this inspection.
          </Text>
        ) : (
          <Stack>
            {draft.sheets.map((s, i) => (
              <MeasurementGrid
                key={s.poLineId}
                index={i}
                lotQty={detail.lots.find((l) => l.poLineId === s.poLineId)?.lotQty ?? 0}
                sheet={s}
                results={detail.measurements.filter((m) => m.poLineId === s.poLineId)}
                onChange={(next) =>
                  update((d) => ({
                    ...d,
                    sheets: d.sheets.map((x) => (x.poLineId === next.poLineId ? next : x)),
                  }))
                }
              />
            ))}
            <Button
              variant="light"
              loading={checkMeasurements.busy}
              onClick={() =>
                void checkMeasurements
                  .run()
                  .then(setDetail)
                  .catch(() => undefined)
              }
            >
              Check against spec
            </Button>
            {detail.measurementDefects > 0 && (
              <Text fz="sm" c="red">
                {detail.measurementDefects} piece(s) out of tolerance
              </Text>
            )}
            <ActionError error={checkMeasurements.error} />
          </Stack>
        )}
      </Card>

      <Card withBorder padding="sm">
        <Title order={2} fz="h4" mb="xs">
          Photos
        </Title>
        <Text fz="sm" c="dimmed" mb="xs">
          {detail.photos.length} attached. At least one photo is needed to submit.
        </Text>
        {detail.photos.length > 0 && (
          <Stack gap={2} mb="xs">
            {detail.photos.map((p) => (
              <Text key={p.id} fz="sm">
                {p.originalName}
              </Text>
            ))}
          </Stack>
        )}
        <PhotoCapture
          owner={`qa:${id}`}
          channel="files"
          retentionClass="photo_2y"
          onUploaded={async (file, p) => {
            await api.qa.addPhoto(id, { fileId: file.id, capturedAt: p.capturedAt }, p.key);
            await qc.invalidateQueries({ queryKey: ['qa', 'inspection', id] });
          }}
        />
      </Card>

      <Card withBorder padding="sm">
        <Textarea
          label="Notes"
          autosize
          minRows={2}
          value={draft.notes}
          onChange={(e) => {
            const v = e.currentTarget.value;
            update((d) => ({ ...d, notes: v }));
          }}
        />
      </Card>

      <ActionError error={submit.error} />
      <Button size="lg" color="indigo" loading={submit.busy} onClick={() => void onSubmit()}>
        {submit.error ? 'Retry submit' : 'Submit inspection'}
      </Button>
      <Text fz="xs" c="dimmed" ta="center">
        Draft saved on this phone {new Date(draft.updatedAt).toLocaleTimeString()}.
      </Text>
    </Stack>
  );
}

function TallyRow({
  type,
  tally,
  onChange,
}: {
  type: DefectType;
  tally: Record<string, number>;
  onChange: (cls: DefectClass, delta: number) => void;
}) {
  const [cls, setCls] = useState<DefectClass>(type.defaultClass);
  const n = tally[tallyKey(type.code, cls)] ?? 0;
  const others = (['critical', 'major', 'minor'] as const)
    .filter((c) => c !== cls && (tally[tallyKey(type.code, c)] ?? 0) > 0)
    .map((c) => `${CLASS_LABEL[c]} ${tally[tallyKey(type.code, c)]}`);
  return (
    <div data-testid={`tally-${type.code}`}>
      <Group justify="space-between" wrap="nowrap" gap="xs">
        <div style={{ minWidth: 0 }}>
          <Text fz="sm" fw={500} truncate>
            {type.name}
          </Text>
          <Text fz="xs" c="dimmed">
            {type.code}
            {others.length ? ` · also ${others.join(', ')}` : ''}
          </Text>
        </div>
        <Group gap={4} wrap="nowrap">
          <ActionIcon
            size={44}
            variant="default"
            aria-label={`Remove ${type.code} ${cls}`}
            disabled={n === 0}
            onClick={() => onChange(cls, -1)}
          >
            <IconMinus size={18} />
          </ActionIcon>
          <Text w={28} ta="center" fw={700} aria-label={`${type.code} ${cls} count`}>
            {n}
          </Text>
          <ActionIcon size={44} aria-label={`Add ${type.code} ${cls}`} onClick={() => onChange(cls, 1)}>
            <IconPlus size={18} />
          </ActionIcon>
        </Group>
      </Group>
      <SegmentedControl
        size="xs"
        mt={4}
        value={cls}
        onChange={(v) => setCls(v as DefectClass)}
        aria-label={`${type.code} class`}
        data={(['critical', 'major', 'minor'] as const).map((c) => ({ value: c, label: CLASS_LABEL[c] }))}
      />
    </div>
  );
}

/** POM × piece grid (spec UI-09). Spec values and tolerances come back from the server after a check. */
function MeasurementGrid({
  index,
  lotQty,
  sheet,
  results,
  onChange,
}: {
  index: number;
  lotQty: number;
  sheet: MeasurementSheet;
  results: MeasurementResult[];
  onChange: (s: MeasurementSheet) => void;
}) {
  const [pom, setPom] = useState('');
  const spec = new Map(results.map((r) => [r.pomCode, r]));
  const result = new Map(results.map((r) => [cellKey(r.pieceNo, r.pomCode), r]));
  const addPom = () => {
    const code = pom.trim().toUpperCase();
    if (!code || sheet.poms.includes(code)) return;
    onChange({ ...sheet, poms: [...sheet.poms, code], pieces: Math.max(sheet.pieces, 1) });
    setPom('');
  };
  const pieces = Array.from({ length: sheet.pieces }, (_, i) => i + 1);
  return (
    <div>
      <Text fw={600} fz="sm">
        Line {index + 1} · lot {lotQty}
      </Text>
      {sheet.poms.length > 0 && (
        <div style={{ overflowX: 'auto' }}>
          <table className="mgrid" aria-label={`Measurements line ${index + 1}`}>
            <thead>
              <tr>
                <th scope="col">POM</th>
                {pieces.map((p) => (
                  <th key={p} scope="col">
                    #{p}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {sheet.poms.map((code) => {
                const s = spec.get(code);
                return (
                  <tr key={code}>
                    <th scope="row" style={{ textAlign: 'left' }}>
                      <Text fz="xs" fw={600}>
                        {code}
                      </Text>
                      {s && (
                        <Text fz={10} c="dimmed">
                          {Number(s.specCm)} −{Number(s.toleranceMinusCm)}/+{Number(s.tolerancePlusCm)}
                        </Text>
                      )}
                    </th>
                    {pieces.map((p) => {
                      const k = cellKey(p, code);
                      const v = sheet.values[k] ?? '';
                      const r = result.get(k);
                      const out = r && Number(r.measuredCm) === Number(v) && !r.withinTolerance;
                      return (
                        <td key={p} data-out={out || undefined}>
                          <input
                            aria-label={`${code} piece ${p} (cm)`}
                            inputMode="decimal"
                            value={v}
                            onChange={(e) => {
                              const val = e.currentTarget.value.replace(/[^\d.]/g, '');
                              onChange({ ...sheet, values: { ...sheet.values, [k]: val } });
                            }}
                          />
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <Group mt="xs" gap="xs" align="flex-end" wrap="nowrap">
        <TextInput
          style={{ flex: 1 }}
          label="Point of measure"
          placeholder="e.g. CHEST"
          value={pom}
          onChange={(e) => setPom(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') addPom();
          }}
        />
        <Button variant="default" onClick={addPom}>
          Add POM
        </Button>
        <Button
          variant="default"
          disabled={sheet.poms.length === 0}
          onClick={() => onChange({ ...sheet, pieces: sheet.pieces + 1 })}
        >
          Add piece
        </Button>
      </Group>
    </div>
  );
}

/** Submitted inspection: the result the API computed (AC-11) and why it failed, if it did. */
function ResultView({ detail: d }: { detail: InspectionDetail }) {
  const pass = d.result === 'pass';
  return (
    <Stack>
      <Header d={d} />
      <Card withBorder padding="md" bg={pass ? 'green.0' : d.result === 'fail' ? 'red.0' : undefined}>
        <Text fz="sm" c="dimmed">
          Result
        </Text>
        <Title
          order={2}
          c={pass ? 'green.8' : d.result === 'fail' ? 'red.8' : undefined}
          data-testid="result"
        >
          {d.result.toUpperCase()}
        </Title>
        <Group gap="xs" mt="xs">
          <Badge color="gray" variant="light" size="lg">
            Critical {d.criticalCount}
          </Badge>
          <Badge color="gray" variant="light" size="lg">
            Major {d.majorCount}
          </Badge>
          <Badge color="gray" variant="light" size="lg">
            Minor {d.minorCount}
          </Badge>
        </Group>
        {d.failedClasses.length > 0 && (
          <Text mt="xs" c="red.8">
            Over the limit: {d.failedClasses.map((c) => CLASS_LABEL[c].toLowerCase()).join(', ')}
          </Text>
        )}
        {d.measurementDefects > 0 && (
          <Text fz="sm" mt={4}>
            Includes {d.measurementDefects} piece(s) out of measurement tolerance.
          </Text>
        )}
        <Text fz="sm" mt={4}>
          Units inspected: {d.sampleInspected ?? '—'} · photos: {d.photos.length}
        </Text>
      </Card>
      <Button component={Link} to="/inspections" variant="default">
        Back to my inspections
      </Button>
    </Stack>
  );
}
