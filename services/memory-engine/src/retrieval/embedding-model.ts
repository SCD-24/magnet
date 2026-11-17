/**
 * Whose embedding model a user's index is embedded with. No setting row means
 * {@link EMBEDDINGS_DEFAULT} ('off'): nothing of that user is sent to an embedding model.
 */
import { EMBEDDINGS_DEFAULT } from '@magnet/api-contract/retrieval';
import type pg from 'pg';
import type { RetrievalSettings } from '../config.js';

/** The embedding model wanted for a user; `name` is `<provider>:<model>`, as stored in the index. */
export interface WantedModel {
  readonly provider: string;
  readonly model: string;
  readonly name: string;
}

interface SettingRow {
  embeddings: string;
  provider: string | null;
  model: string | null;
}

const SETTING_SQL = `SELECT embeddings, provider, model FROM memory.retrieval_setting
  WHERE user_id = $1`;

/**
 * The index name of a model.
 * @param provider - provider id.
 * @param model - the provider's model id.
 * @returns the model with its name `<provider>:<model>`.
 */
function named(provider: string, model: string): WantedModel {
  return { provider, model, name: `${provider}:${model}` };
}

/**
 * The model a stored mode asks for.
 * @param row - the user's setting row; undefined when the user has none.
 * @param retrieval - the deployment's retrieval settings.
 * @returns the wanted model, or undefined for none.
 */
function modelOf(row: SettingRow | undefined, retrieval: RetrievalSettings) {
  const mode = row?.embeddings ?? EMBEDDINGS_DEFAULT;
  if (mode === 'default' && retrieval.embeddingModel !== undefined) {
    return named(retrieval.embeddingModel.provider, retrieval.embeddingModel.model);
  }
  if (mode === 'custom' && row?.provider && row.model) return named(row.provider, row.model);
  return undefined;
}

/**
 * Read the embedding model wanted for a user. Runs on the caller's withUserContext client.
 * @param c - client inside withUserContext(userId).
 * @param userId - the user.
 * @param retrieval - the retrieval view of the configuration (the deployment's model).
 * @returns undefined for 'off' or no row; the deployment's model (if any) for 'default'; the
 *   row's provider and model for 'custom'.
 */
export async function wantedModel(
  c: pg.ClientBase,
  userId: string,
  retrieval: RetrievalSettings,
): Promise<WantedModel | undefined> {
  const { rows } = await c.query<SettingRow>(SETTING_SQL, [userId]);
  return modelOf(rows[0], retrieval);
}
