import type { JsonValue } from 'orca'
import { parse as parseYaml } from '../vendor/yaml/index.js'

const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)(?:\r?\n([\s\S]*))?$/

export type ParsedSkillMarkdown = {
  name: string | null
  description: string
  frontmatter: Record<string, JsonValue>
  body: string
}

function toJsonValue(value: unknown, depth = 0): JsonValue {
  if (depth > 12 || value === null || value === undefined) {
    return null
  }
  if (typeof value === 'string' || typeof value === 'boolean') {
    return value
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null
  }
  if (typeof value === 'bigint') {
    return value.toString()
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString()
  }
  if (Array.isArray(value)) {
    return value.map((item) => toJsonValue(item, depth + 1))
  }
  if (typeof value === 'object') {
    const out: Record<string, JsonValue> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (PROTOTYPE_KEYS.has(k) || v === undefined) continue
      out[k] = toJsonValue(v, depth + 1)
    }
    return out
  }
  return String(value)
}

export function parseSkillMarkdown(raw: string): ParsedSkillMarkdown {
  const normalized = raw.startsWith('\uFEFF') ? raw.slice(1) : raw
  const match = FRONTMATTER_RE.exec(normalized)
  if (!match) {
    return {
      name: null,
      description: '',
      frontmatter: {},
      body: normalized
    }
  }

  const yamlSource = match[1] ?? ''
  const body = match[2] ?? ''

  let parsed: unknown
  try {
    parsed = parseYaml(yamlSource)
  } catch {
    return {
      name: null,
      description: '',
      frontmatter: {},
      body: normalized
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      name: null,
      description: '',
      frontmatter: {},
      body
    }
  }

  const sanitized = toJsonValue(parsed)
  const frontmatter =
    sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)
      ? sanitized
      : {}

  const rawName = frontmatter.name
  const rawDescription = frontmatter.description
  const name = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : null
  const description = typeof rawDescription === 'string' ? rawDescription.trim() : ''

  return {
    name,
    description,
    frontmatter,
    body
  }
}
