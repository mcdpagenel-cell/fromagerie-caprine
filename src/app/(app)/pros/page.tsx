import type { Metadata } from 'next';

import { ProsPanel } from '@/components/pros/ProsPanel';
import { PageHeader, SectionCard } from '@/components/ui';
import { getSalesInRange, getSettings, listClientsPros } from '@/lib/repo';
import { todayISO } from '@/lib/format';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Clients pros & factures' };

export default async function ProsPage() {
  const year = Number(todayISO().slice(0, 4));
  const [settings, clients, sales] = await Promise.all([
    getSettings(),
    listClientsPros(),
    getSalesInRange(`${year}-01-01`, `${year}-12-31`),
  ]);
  const proSales = sales.filter((s) => s.clientType === 'pro');

  return (
    <div className="mx-auto w-full max-w-5xl space-y-3.5">
      <PageHeader
        eyebrow="B2B"
        title="Clients pros & factures"
        subtitle={`${settings.farmName} · factures, règlements et historique annuel`}
      />
      <SectionCard title="Facturation & suivi" subtitle="Générez une facture imprimable/PDF et suivez les règlements">
        <ProsPanel settings={settings} clients={clients} initialSales={proSales} initialYear={year} />
      </SectionCard>
    </div>
  );
}
