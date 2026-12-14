import { NextResponse } from 'next/server';
import { syncEzraPrs } from '@/lib/ezra-sync';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// POST: check the next bounded batch; later calls continue at the saved cursor.
export async function POST() {
  try {
    return NextResponse.json({ ok: true, ...(await syncEzraPrs({ force: true })) });
  } catch (e) {
    return NextResponse.json({ error: e.message }, { status: e.code === 'NO_DB_URL' ? 503 : 500 });
  }
}

