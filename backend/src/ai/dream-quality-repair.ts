import type { AppLanguage } from './app-language.js';

/**
 * One fixed repair note for a quality miss. It names the missed rule only.
 * It never carries the dream, the rejected JSON, or a second sample of the
 * same instruction. Safety and schema do not reach this.
 */
type Trio = Record<AppLanguage, string>;

const GENERIC: Trio = {
  tr: 'Önceki taslak alan kurallarını kaçırdı. JSON anahtarlarını koru. Özet, duygu, yorum ve sonuçta rüyacının yazdığı somut imge adını bir kez bırak; anlamı çevresine yaz. Olay sırasını kopyalama.',
  en: 'The previous draft missed the field rules. Keep the JSON keys. In summary, emotionalTheme, interpretation and conclusion, keep one concrete image in the dreamer\'s word once and write the meaning around it. Do not copy the sequence.',
  ru: 'Прошлый черновик пропустил правила полей. Сохрани ключи JSON. В summary, emotionalTheme, interpretation и conclusion один раз оставь конкретный образ словом человека и напиши смысл вокруг него. Не копируй порядок событий.',
};

const SPECIFIC: Record<string, Trio> = {};

function share(keys: string[], note: Trio): void {
  for (const key of keys) SPECIFIC[key] = note;
}

share(['ungrounded', 'ungrounded_section', 'weak_interpretation', 'echo_reading', 'plot_recap'], {
  tr: 'Özet, duygu, yorum ve sonuçta rüyacının yazdığı somut imge adını bir kez bırak. Eş anlamla değiştirme. Anlamı o adın çevresine yaz. Olay sırasını kopyalama ve aynı adı her cümleye dizme.',
  en: 'In summary, emotionalTheme, interpretation and conclusion, keep one concrete image in the dreamer\'s word, once. Do not replace it with a synonym or place it in every sentence. Write the meaning around that word and do not copy the sequence.',
  ru: 'В summary, emotionalTheme, interpretation и conclusion один раз оставь конкретный образ словом человека. Не заменяй его синонимом и не ставь в каждое предложение. Смысл пиши вокруг этого слова и не копируй порядок событий.',
});

share(['weak_conclusion', 'extra_question', 'handed_back'], {
  tr: 'Sonuç anlatılan imgenin adını taşısın. Düz cümle yaz veya tek açık soru sor: ne, nasıl, hangi, nerede, kim veya neden. mı, mi, mu, mü sorma. Birden fazla soru işareti kullanma. Başka alanda soru işareti kullanma.',
  en: 'The conclusion must name one told image. Write a plain sentence or one open question using what, how, which, where, who or why. Do not ask yes/no, do not use more than one question mark, and do not use a question mark in any other field.',
  ru: 'Conclusion должно назвать рассказанный образ. Напиши обычную фразу или один открытый вопрос со словом что, как, какой, где, кто или почему. Не задавай вопрос «да/нет», не ставь больше одного вопросительного знака и не ставь его в других полях.',
});

share(['emotion_contradiction'], {
  tr: 'Söylenen duyguyu tersine çevirme. Olumlanan duyguyu yok sayma veya "X\'ten çok" diye düşürme. Olumsuzlanan duyguyu varmış gibi yazma. "korkmadım" dendiyse "korkmuyorsun" yaz.',
  en: 'Do not reverse a stated feeling. Do not deny a feeling the dreamer affirmed or lower it with "rather than". Do not write a negated feeling as if it were present.',
  ru: 'Не переворачивай названное чувство. Не отрицай утверждённое чувство и не снижай его оборотом «скорее чем». Не пиши отрицаемое чувство как присутствующее.',
});

share(['invented_image', 'invented_symbol'], {
  tr: 'Anlatılmayan imge, kişi veya yer ekleme. symbols listesine yalnızca rüyacının yazdığı isim öbeklerini koy.',
  en: 'Do not add an image, person or place that was not told. Put in symbols only noun phrases the dreamer wrote.',
  ru: 'Не добавляй образ, человека или место, о которых не было сказано. В symbols клади только словосочетания, которые написал человек.',
});

share(['unsupported_personal_fact'], {
  tr: 'Rüyada veya verilen bağlamda geçmeyen iş, ilişki, aile, para, okul, sağlık ya da çocukluk yazma.',
  en: 'Do not write work, relationship, family, money, school, health or childhood unless the dream or the given context names it.',
  ru: 'Не пиши работу, отношения, семью, деньги, учёбу, здоровье или детство, если сон или данный контекст этого не называет.',
});

share(['history_date', 'history_absolute', 'history_fate', 'history_count', 'history_unsupported'], {
  tr: 'Geçmişe yalnızca verilen önceki rüya öğesiyle bağ kur. Listelenmeyen tekrar, sayı, tarih veya kader yazma.',
  en: 'Link to the past only through a listed prior-dream item. Do not add an unlisted recurrence, count, date or fate.',
  ru: 'Связывай с прошлым только указанный элемент прошлых снов. Не добавляй неуказанное повторение, число, дату или судьбу.',
});

share(['thin_section'], {
  tr: 'summary, emotionalTheme, interpretation ve conclusion kısa kalmasın. Destek yoksa dailyLifeReflection boş dize olsun.',
  en: 'summary, emotionalTheme, interpretation and conclusion must stay readable. If nothing supports it, dailyLifeReflection stays an empty string.',
  ru: 'summary, emotionalTheme, interpretation и conclusion не должны быть слишком короткими. Если поддержки нет, dailyLifeReflection — пустая строка.',
});

share(['language_mismatch'], {
  tr: 'Yanıtın tamamını Türkçe yaz ve JSON anahtarlarını koru.',
  en: 'Write the whole reply in English and keep the JSON keys.',
  ru: 'Весь ответ напиши по-русски и сохрани ключи JSON.',
});

share(['duplicate_sections'], {
  tr: 'Alanları birbirinin kopyası yapma. Her alan kendi görevini ayrı yazsın.',
  en: 'Do not make the fields copies of each other. Each field does its own job.',
  ru: 'Не делай поля копиями друг друга. У каждого поля своя задача.',
});

share(['generic_boilerplate', 'generic_reflection'], {
  tr: 'Kalıp tavsiye yazma. Bağlam yoksa dailyLifeReflection boş dize olsun.',
  en: 'Do not write stock advice. If no context supports it, dailyLifeReflection stays an empty string.',
  ru: 'Не пиши шаблонный совет. Если контекст этого не поддерживает, dailyLifeReflection — пустая строка.',
});

share(['dictionary_style'], {
  tr: 'X = Y kalıbı ve "anlam:" yazma. İmgeyi doğal cümlenin içinde bir kez an.',
  en: 'Do not write X = Y or "Meaning:". Name the image once inside a natural sentence.',
  ru: 'Не пиши X = Y и «Значение:». Назови образ один раз внутри естественной фразы.',
});

share(['symbol_list'], {
  tr: 'symbols en fazla sekiz benzersiz isim öbeği olsun.',
  en: 'symbols holds at most eight unique noun phrases.',
  ru: 'В symbols не больше восьми неповторяющихся словосочетаний.',
});

/** The note for this gate, in the reply language. Never includes the dream. */
export function dreamQualityRepairNote(stage: string, language: AppLanguage): string {
  return (SPECIFIC[stage] ?? GENERIC)[language];
}
