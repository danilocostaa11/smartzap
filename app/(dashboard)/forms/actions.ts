'use server'

import { getAdminClientForSession } from '@/lib/supabase-server-admin'
import type { LeadForm } from '@/types'

export interface FormsInitialData {
  forms: LeadForm[]
  tags: string[]
  publicBaseUrl: string
}

/**
 * Busca dados iniciais de formulários no servidor (RSC).
 */
export async function getFormsInitialData(): Promise<FormsInitialData> {
  // Service role só com sessão admin válida (a chave publicável não lê mais contacts).
  const supabase = await getAdminClientForSession()
  if (!supabase) {
    return { forms: [], tags: [], publicBaseUrl: getPublicBaseUrl() }
  }

  // Buscar formulários e tags em paralelo
  const [formsResult, tagsResult] = await Promise.all([
    supabase
      .from('lead_forms')
      .select('*')
      .order('created_at', { ascending: false }),

    supabase
      .from('contacts')
      .select('tags')
      .not('tags', 'is', null)
  ])

  // Extrair tags únicas
  const allTags = new Set<string>()
  ;(tagsResult.data || []).forEach(row => {
    if (Array.isArray(row.tags)) {
      row.tags.forEach((tag: string) => allTags.add(tag))
    }
  })

  return {
    forms: (formsResult.data || []) as LeadForm[],
    tags: Array.from(allTags).sort(),
    publicBaseUrl: getPublicBaseUrl()
  }
}

/** URL base para formulários públicos */
function getPublicBaseUrl(): string {
  return process.env.NEXT_PUBLIC_APP_URL ||
    process.env.VERCEL_URL ||
    'http://localhost:3000'
}
