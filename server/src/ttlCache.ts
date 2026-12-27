/**
 * Кеш результатів важких запитів у пам'яті процесу.
 *
 * Запити «Енергії» читають усю таблицю замірів, а D1 на безкоштовному
 * тарифі має денний ліміт читань: без кешу кілька відкриттів сторінки
 * зупиняли весь дашборд до півночі UTC.
 */
export function ttlCache<T>(ttlMs: number): (key: string, load: () => Promise<T>) => Promise<T> {
  const entries = new Map<string, { expires: number; value: Promise<T> }>();

  return (key, load) => {
    const hit = entries.get(key);
    if (hit && hit.expires > Date.now()) return hit.value;

    // Кешуємо сам проміс: одночасні запити не читають базу двічі.
    const value = load();
    entries.set(key, { expires: Date.now() + ttlMs, value });
    // Помилку не тримаємо — наступний запит спробує знову.
    value.catch(() => entries.delete(key));
    return value;
  };
}
