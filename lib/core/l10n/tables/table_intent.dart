/// Intent engine — TR / EN / RU. Reflection, never a forecast.
library;

import '../l10n_triple.dart';

const kL10nIntent = <String, L10nTriple>{
  'intent.title': L10nTriple(
    'Bugün ruhun neye ihtiyaç duyuyor?',
    'What does your spirit need today?',
    'В чём сегодня нуждается твоя душа?',
  ),
  'intent.subtitle': L10nTriple(
    'Seçmek isteğe bağlı. Yedi keşif de açık kalır.',
    'Choosing is optional. All seven discoveries stay open.',
    'Выбор необязателен. Все семь открытий остаются открытыми.',
  ),
  'intent.skip': L10nTriple('Şimdi değil', 'Not now', 'Не сейчас'),
  'intent.skipped': L10nTriple(
    'Niyet seçmeden de buradasın.',
    'You are here without naming an intention.',
    'Ты здесь и без названного намерения.',
  ),
  'intent.choose': L10nTriple('Niyet seç', 'Choose an intention', 'Выбрать намерение'),
  'intent.change': L10nTriple('Değiştir', 'Change', 'Изменить'),
  'intent.clear': L10nTriple('Niyeti sil', 'Delete intention', 'Удалить намерение'),
  'intent.cancel': L10nTriple('Vazgeç', 'Cancel', 'Отмена'),
  'intent.luna': L10nTriple('Luna’nın önerisi', 'Luna’s suggestion', 'Предложение Luna'),
  'intent.history': L10nTriple(
    'Geçmiş keşiflerim öneriye katılsın',
    'Let my past discoveries shape this suggestion',
    'Пусть прошлые открытия участвуют в предложении',
  ),
  'intent.trace': L10nTriple(
    'Günün izine bir cümle bırak',
    'Leave one sentence on today’s trace',
    'Оставить одну фразу в следе дня',
  ),
  'intent.trace.saved': L10nTriple(
    'Bugünün izine bırakıldı.',
    'Left on today’s trace.',
    'Оставлено в следе дня.',
  ),
  'intent.trace.kept': L10nTriple(
    'Günün izinde zaten senin cümlen var.',
    'Today’s trace already holds your sentence.',
    'В следе дня уже есть твоя фраза.',
  ),
  'intent.trace.sentence': L10nTriple(
    'Bugün niyetim: {intent}.',
    'My intention today: {intent}.',
    'Моё намерение сегодня: {intent}.',
  ),
  'intent.privacy': L10nTriple(
    'Bu niyet yalnızca bu hesapta, bu cihazda durur. Reklam veya analitik için kullanılmaz.',
    'This intention stays on this account, on this device. It is not used for ads or analytics.',
    'Это намерение остаётся в этом аккаунте, на этом устройстве. Оно не уходит в рекламу или аналитику.',
  ),
  'intent.talk': L10nTriple(
    'Luna ile konuş',
    'Talk with Luna',
    'Поговорить с Luna',
  ),
  'intent.talk.note': L10nTriple(
    'Keşfi bitirince istersen Luna ile deneyimin üzerine konuşabilirsin. Sohbet sen yazınca başlar.',
    'After a discovery, you can talk with Luna about it if you want. The chat starts when you write.',
    'После открытия, если захочешь, можно поговорить с Luna. Чат начнётся, когда ты напишешь.',
  ),
  'intent.start': L10nTriple(
    '{feature} ile başla',
    'Begin with {feature}',
    'Начать с {feature}',
  ),
  'intent.alt': L10nTriple(
    'Alternatif: {feature}',
    'Alternative: {feature}',
    'Альтернатива: {feature}',
  ),
  'intent.reason.fresh': L10nTriple(
    '{intent} için {feature} sakin bir kapı. Bu bir tahmin değil.',
    'For {intent}, {feature} is a quiet door. This is not a prediction.',
    'Для «{intent}» {feature} — спокойная дверь. Это не предсказание.',
  ),
  'intent.reason.after': L10nTriple(
    '{other} kaydın duruyor. İstersen {feature} ile sürdürebilirsin. Bu bir teşhis değil.',
    '{other} is already in your record. You can continue with {feature} if you wish. This is not a diagnosis.',
    '«{other}» уже есть в твоих записях. Если хочешь, можно продолжить с {feature}. Это не диагноз.',
  ),
  'intent.reason.revisit': L10nTriple(
    '{intent} ile {feature} daha önce açılmış. Aynı kapı yeniden burada.',
    '{feature} was opened before with {intent}. The same door is here again.',
    '{feature} уже открывалось с намерением «{intent}». Та же дверь снова здесь.',
  ),
  'intent.reason.continue': L10nTriple(
    'Dün {feature} ile bu niyete bakmıştın. İstersen oradan devam edebilirsin.',
    'Yesterday you met this intention through {feature}. You can continue from there if you wish.',
    'Вчера ты смотрел на это намерение через {feature}. Если хочешь, можно продолжить оттуда.',
  ),
  'intent.luna.note': L10nTriple(
    'Paylaşılan niyet: {intent}. Yalnızca yansıma bağlamı; tahmin veya teşhis yok.',
    'Shared intention: {intent}. Reflection context only; no prediction or diagnosis.',
    'Названное намерение: {intent}. Только контекст для размышления; без предсказания и диагноза.',
  ),
  'intent.choice.love': L10nTriple(
    'Aşk ve ilişkiler',
    'Love and relationships',
    'Любовь и отношения',
  ),
  'intent.choice.peace': L10nTriple(
    'Huzur ve içsel denge',
    'Peace and inner balance',
    'Покой и внутреннее равновесие',
  ),
  'intent.choice.future': L10nTriple(
    'Gelecek merakı',
    'Curiosity about the future',
    'Интерес к будущему',
  ),
  'intent.choice.direction': L10nTriple(
    'Kararsızlık ve yön arayışı',
    'Uncertainty and seeking direction',
    'Нерешительность и поиск направления',
  ),
  'intent.choice.selfDiscovery': L10nTriple(
    'Kendini keşfetme',
    'Self-discovery',
    'Самопознание',
  ),
  'intent.choice.beginning': L10nTriple(
    'Yeni başlangıç',
    'A new beginning',
    'Новое начало',
  ),
  'intent.choice.dreams': L10nTriple(
    'Rüyalarını anlamlandırma',
    'Making sense of dreams',
    'Осмысление снов',
  ),
  'intent.choice.open': L10nTriple(
    'Belirli bir niyetim yok',
    'I don’t have a specific intention',
    'У меня нет конкретного намерения',
  ),
  'intent.privacy.delete': L10nTriple(
    'Niyet geçmişini sil',
    'Delete intention history',
    'Удалить историю намерений',
  ),
  'intent.privacy.delete.sub': L10nTriple(
    'Seçtiğin niyet ve niyet geçmişi bu cihazdan silinir.',
    'Your chosen intention and its history are removed from this device.',
    'Выбранное намерение и его история удаляются с этого устройства.',
  ),
  'intent.privacy.confirm.title': L10nTriple(
    'Niyet geçmişi silinsin mi?',
    'Delete intention history?',
    'Удалить историю намерений?',
  ),
  'intent.privacy.confirm.body': L10nTriple(
    'Aktif niyet ve önceki seçimler bu hesaptan kalkar. Keşiflerin durur.',
    'The active intention and earlier choices leave this account. Your discoveries stay.',
    'Активное намерение и прежние выборы уйдут из этого аккаунта. Открытия останутся.',
  ),
  'intent.privacy.deleted': L10nTriple(
    'Niyet geçmişi silindi.',
    'Intention history deleted.',
    'История намерений удалена.',
  ),
  'intent.delete.word': L10nTriple('Sil', 'Delete', 'Удалить'),
};
