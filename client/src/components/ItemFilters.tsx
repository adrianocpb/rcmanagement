import { AlertCircle } from 'lucide-react';
import { todayLocal } from '../lib/format';
import { useStatuses } from '../lib/queries';

/**
 * Épico ou outcome atrasado: ainda aberto (nem concluído nem cancelado) e com a data final
 * (épico: end_date; outcome: target_date) antes de hoje. Mesmo critério do dashboard de outcomes.
 */
export function isItemOverdue(item: { is_completed: number; is_canceled: number }, due: string | null, today = todayLocal()) {
  return !item.is_completed && !item.is_canceled && !!due && due < today;
}

/** Filtro por status (coluna do quadro) das listas de épicos e outcomes. */
export function StatusFilter({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const { data: statuses } = useStatuses();
  return (
    <select
      className={`input w-auto py-1.5${value ? ' filter-active' : ''}`}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      aria-label="Filtrar por status"
    >
      <option value="">Status: todos</option>
      {statuses
        ?.filter((s) => s.active || String(s.id) === value)
        .map((s) => (
          <option key={s.id} value={s.id}>
            {s.name}
          </option>
        ))}
    </select>
  );
}

/** Caixa "Somente atrasados". */
export function OverdueFilter({ value, onChange, title }: { value: boolean; onChange: (v: boolean) => void; title?: string }) {
  return (
    <label
      className={`flex cursor-pointer items-center gap-1.5 rounded-md border border-transparent px-1.5 py-1 text-sm text-slate-600 select-none${value ? ' filter-active' : ''}`}
      title={title}
    >
      <input type="checkbox" className="accent-red-600" checked={value} onChange={(e) => onChange(e.target.checked)} /> Somente atrasados
    </label>
  );
}

/** Selo "Atrasado" dos cards. */
export function OverdueBadge({ title }: { title?: string }) {
  return (
    <span className="inline-flex items-center gap-0.5 rounded bg-red-50 px-1.5 py-0.5 text-[11px] font-medium text-red-700" title={title}>
      <AlertCircle size={11} /> Atrasado
    </span>
  );
}

/** Selo do cabeçalho da coluna do quadro: quantos itens atrasados há nela. */
export function OverdueColumnBadge({ count, noun }: { count: number; noun: string }) {
  if (!count) return null;
  return (
    <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-red-50 px-1.5 text-xs font-medium text-red-700" title={`${count} ${noun} atrasado(s)`}>
      <AlertCircle size={11} /> {count}
    </span>
  );
}
