import { BroadcastSignal, SupabaseSignal, type SignalChannel } from './signal';

/**
 * Servidor das salas: Supabase Realtime (só o canal de mensagens "broadcast",
 * sem tabelas e sem guardar nada). A chave abaixo é a chave pública (anon) do
 * projeto: ela só permite o que as regras do projeto liberam.
 */
export const SUPABASE_URL = 'https://zsynyzsaoewqxdbrkpvk.supabase.co';
export const SUPABASE_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InpzeW55enNhb2V3cXhkYnJrcHZrIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTY3NzA0NjMsImV4cCI6MjExMjM0NjQ2M30.1bOsmXK59QcN9RzKKPTTXmNGWRG0YygnUEKGgBk1erg';

/** `?sinal=local` usa o canal entre abas do mesmo navegador (teste sem internet). */
export function makeSignal(search = typeof location !== 'undefined' ? location.search : ''): SignalChannel {
  if (new URLSearchParams(search).get('sinal') === 'local') return new BroadcastSignal();
  return new SupabaseSignal(SUPABASE_URL, SUPABASE_ANON_KEY);
}
