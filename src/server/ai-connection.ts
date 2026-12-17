import { readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ulid } from 'ulid'
import { z } from 'zod'

import { getConfiguredProvider, isLocalProviderUrl, LlmProviderError } from './adapters/llm'
import { listAnthropicModels } from './adapters/llm/anthropic-models'
import { listLocalModels } from './adapters/llm/local-models'
import { claudeConfig } from './ai-prices'
import { ReaderError } from './reader-error'
import { credentialKey, seal, unseal } from './sealed'

const credentialsSchema = z.object({ apiKey: z.string().min(1), model: z.string().min(1) })
const sealedSchema = z.object({ sealed: z.string(), model: z.string().min(1) })
const localModelSchema = z.object({ baseUrl: z.string(), model: z.string().min(1) })

/** An address on this computer, without a password, query, or fragment, or null. */
function localAddress(raw: string) {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    return null
  }
  return isLocalProviderUrl(url) && !url.search && !url.hash ? url.href.replace(/\/+$/, '') : null
}

export type AiConnection = ReturnType<typeof createAiConnection>

/**
 * Keep the key in a private file beside the library. Backups and archives never include it.
 * A local model saved in Settings is used instead of Claude until it is turned off. LLM_PROVIDER in .env wins over both.
 */
export function createAiConnection(dataDirectory: string) {
  const path = join(dataDirectory, 'ai-credentials.json')
  const localPath = join(dataDirectory, 'local-model.json')
  // The server's own localhost is not the computer of someone using a shared Reader.
  const shared = () => !!process.env.READER_GATEWAY_SECRET
  // On a shared server the key is encrypted. On one's own computer the file's permissions protect it.
  const encryption = credentialKey()

  function saved() {
    let contents: string
    try {
      contents = readFileSync(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw new ReaderError(503, 'Reader could not read its saved API key.')
    }
    try {
      const stored: unknown = JSON.parse(contents)
      if (!encryption) return credentialsSchema.parse(stored)
      const { sealed, model } = sealedSchema.parse(stored)
      return { apiKey: unseal(sealed, encryption), model }
    } catch {
      return null
    }
  }
  function savedLocal() {
    if (shared()) return null
    let stored: unknown
    try {
      stored = JSON.parse(readFileSync(localPath, 'utf8'))
    } catch {
      return null
    }
    const parsed = localModelSchema.safeParse(stored)
    const baseUrl = parsed.success ? localAddress(parsed.data.baseUrl) : null
    return parsed.success && baseUrl ? { baseUrl, model: parsed.data.model } : null
  }
  const fromEnvironment = () => !!process.env.LLM_PROVIDER?.trim()
  const baseUrl = () => process.env.READER_ANTHROPIC_URL?.trim() || claudeConfig.apiBaseUrl

  function assertEditable() {
    if (fromEnvironment()) throw new ReaderError(409, 'The .env file sets the AI provider. Remove LLM_PROVIDER there to use a key saved in Reader.')
  }
  function checkedLocalAddress(raw: string) {
    if (shared()) throw new ReaderError(403, 'A local model runs on your own computer, so it is not available in a shared Reader.')
    const baseUrl = localAddress(raw)
    if (!baseUrl) throw new ReaderError(400, 'Enter an address on this computer, such as http://127.0.0.1:11434/v1 for Ollama.')
    return baseUrl
  }

  return {
    provider() {
      if (fromEnvironment()) return getConfiguredProvider()
      const local = savedLocal()
      if (local) {
        return getConfiguredProvider({
          LLM_PROVIDER: 'openai_compatible', LLM_BASE_URL: local.baseUrl, LLM_MODEL: local.model,
          LLM_MAX_OUTPUT_TOKENS: process.env.LLM_MAX_OUTPUT_TOKENS || '8192',
          // A model on a laptop can take minutes over a whole paper.
          LLM_TIMEOUT_MS: process.env.LLM_TIMEOUT_MS || '600000',
        })
      }
      const credentials = saved()
      return credentials && getConfiguredProvider({
        LLM_PROVIDER: 'anthropic', LLM_BASE_URL: baseUrl(), LLM_API_KEY: credentials.apiKey, LLM_MODEL: credentials.model,
        // The ceiling for any one task; each task asks for its own allowance under it (a review's second reading, up to 16,000).
        LLM_MAX_OUTPUT_TOKENS: process.env.LLM_MAX_OUTPUT_TOKENS || '16000',
        LLM_THINKING_TOKENS: process.env.LLM_THINKING_TOKENS || '8192',
        LLM_TIMEOUT_MS: process.env.LLM_TIMEOUT_MS || '300000',
      })
    },
    describe() {
      const environment = fromEnvironment()
      const credentials = environment ? null : saved()
      return {
        source: environment ? 'environment' as const : credentials ? 'saved' as const : null,
        keyHint: credentials?.apiKey.slice(-4) ?? null,
        claudeModel: credentials?.model ?? null,
        defaultModel: claudeConfig.defaultModel,
        models: claudeConfig.models.filter(({ offered }) => offered)
          .map(({ id, name, input, output }) => ({ id, name, input, output })),
        pricesCheckedOn: claudeConfig.checkedOn,
        localModel: environment ? null : savedLocal(),
      }
    },
    async save({ apiKey, model }: { apiKey?: string; model: string }) {
      assertEditable()
      const key = apiKey ?? saved()?.apiKey
      if (!key) throw new ReaderError(400, 'Enter an API key.')
      if (key.startsWith('sk-ant-admin')) throw new ReaderError(400, 'This is an Admin key. Create a regular API key in the Claude Console.')
      await mkdir(dataDirectory, { recursive: true, mode: 0o700 })
      const temporary = path + '.' + ulid()
      try {
        await writeFile(temporary, JSON.stringify(encryption ? { sealed: seal(key, encryption), model } : { apiKey: key, model }), { flag: 'wx', mode: 0o600 })
        await rename(temporary, path)
      } finally {
        await rm(temporary, { force: true })
      }
    },
    async remove() {
      assertEditable()
      await rm(path, { force: true })
    },
    async saveLocal({ baseUrl, model }: { baseUrl: string; model: string }) {
      const address = checkedLocalAddress(baseUrl)
      assertEditable()
      await mkdir(dataDirectory, { recursive: true, mode: 0o700 })
      const temporary = localPath + '.' + ulid()
      try {
        await writeFile(temporary, JSON.stringify({ baseUrl: address, model }), { flag: 'wx', mode: 0o600 })
        await rename(temporary, localPath)
      } finally {
        await rm(temporary, { force: true })
      }
    },
    async removeLocal() {
      assertEditable()
      await rm(localPath, { force: true })
    },
    async testLocal(baseUrl: string, signal?: AbortSignal) {
      const address = checkedLocalAddress(baseUrl)
      try {
        return await listLocalModels(new URL(address), signal)
      } catch (error) {
        if (error instanceof LlmProviderError) throw new ReaderError(502, error.message)
        throw error
      }
    },
    async test(apiKey?: string, signal?: AbortSignal) {
      const key = apiKey ?? (fromEnvironment() ? undefined : saved()?.apiKey)
      if (!key) throw new ReaderError(400, 'Enter an API key to test.')
      try {
        return await listAnthropicModels(new URL(baseUrl()), key, signal)
      } catch (error) {
        if (error instanceof LlmProviderError) throw new ReaderError(502, error.message)
        throw error
      }
    },
  }
}
