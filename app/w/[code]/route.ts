import { NextResponse } from 'next/server'
import { resolveLeadShortLink } from '@/lib/handoff/short-link'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const NO_STORE = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' }

/** Redireciona /w/<código> para o wa.me do lead. Código desconhecido → 404 genérico. */
export async function GET(_request: Request, { params }: { params: Promise<{ code: string }> }) {
  const { code } = await params
  const target = await resolveLeadShortLink(code)
  if (!target) return new NextResponse('Link não encontrado ou expirado.', { status: 404, headers: NO_STORE })
  return NextResponse.redirect(target, { status: 302, headers: NO_STORE })
}
