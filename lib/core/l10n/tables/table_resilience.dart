/// Errors, loading, empty, auth — TR / EN / RU.
library;

import '../l10n_triple.dart';

const kL10nResilience = <String, L10nTriple>{
  'resilience.error_title': L10nTriple(
    'Bir anlık aksaklık',
    'A momentary pause',
    'Короткая пауза',
  ),
  'resilience.retry': L10nTriple('TEKRAR DENE', 'TRY AGAIN', 'ЕЩЁ РАЗ'),
  'resilience.chat_loading': L10nTriple(
    'Seni dinliyorum…',
    'I am listening…',
    'Слушаю…',
  ),
  'resilience.memory_loading': L10nTriple(
    'Hafızana bakıyorum…',
    'Looking at what you saved…',
    'Смотрю на то, что ты сохранил…',
  ),
  'resilience.history_loading': L10nTriple(
    'Geçmişine bakıyorum…',
    'I am looking at what you left…',
    'Смотрю на то, что ты оставил…',
  ),
  'resilience.splash_loading': L10nTriple(
    'ORACLY açılıyor…',
    'ORACLY is opening…',
    'ORACLY открывается…',
  ),
  'resilience.generic_loading': L10nTriple(
    'Bir saniye…',
    'One second…',
    'Секунду…',
  ),
  'resilience.settings_loading': L10nTriple(
    'Ayarlar açılıyor…',
    'Settings are opening…',
    'Настройки открываются…',
  ),
  'resilience.achievements_loading': L10nTriple(
    'Hatırladıklarına bakıyorum…',
    'Looking back at what you have shared…',
    'Смотрю на то, что ты уже открыл…',
  ),
  'resilience.profile_loading': L10nTriple(
    'Profilin açılıyor…',
    'Your profile is opening…',
    'Профиль открывается…',
  ),
  'resilience.generic_failed': L10nTriple(
    'Şu an açılamadı. Biraz sonra tekrar deneyebilirsin.',
    'Could not open this right now. You can try again in a moment.',
    'Сейчас не открылось. Можно попробовать через мгновение.',
  ),
  'resilience.offline': L10nTriple(
    'Bağlantı kurulamadı. Biraz sonra tekrar deneyebilirsin.',
    'Connection could not be made. You can try again in a moment.',
    'Связь не установилась. Можно попробовать через мгновение.',
  ),
  'resilience.temporary': L10nTriple(
    'Geçici bir aksaklık oldu. Bir daha deneyelim.',
    'A temporary pause happened. Let us try again.',
    'Случилась короткая пауза. Давай попробуем ещё раз.',
  ),
  'resilience.invalid_input': L10nTriple(
    'Bu girdiyle ilerleyemedim. Biraz netleştirip tekrar dene.',
    'I could not continue with this input. Clarify a little and try again.',
    'С этим вводом не получилось. Уточни немного и попробуй снова.',
  ),
  'resilience.analysis_unavailable': L10nTriple(
    'Analiz şu an hazır değil. Biraz sonra tekrar deneyebilirsin.',
    'Analysis is not ready right now. You can try again in a moment.',
    'Анализ сейчас не готов. Можно попробовать через мгновение.',
  ),
  'resilience.history_failed': L10nTriple(
    'Geçmişe şu an ulaşılamıyor. Biraz sonra tekrar deneyebilirsin.',
    'History is unreachable right now. You can try again in a moment.',
    'История сейчас недоступна. Можно попробовать через мгновение.',
  ),
  'resilience.history_failed_title': L10nTriple(
    'Geçmiş açılamadı',
    'History could not open',
    'История не открылась',
  ),
  'resilience.slow': L10nTriple(
    'Yanıt beklenenden uzun sürüyor. Bir an bekle veya tekrar dene.',
    'The reply is taking longer than usual. Wait a moment or try again.',
    'Ответ идёт дольше обычного. Подожди немного или попробуй снова.',
  ),
  'resilience.ai_unavailable': L10nTriple(
    "Luna'ya ulaşamadım. Bir daha deneyelim.",
    "I couldn't reach Luna. Let's try again.",
    'Не удалось связаться с Luna. Давай попробуем ещё раз.',
  ),
  'resilience.ai_config': L10nTriple(
    'Luna henüz hazır değil. Lütfen daha sonra tekrar dene.',
    'Luna is not ready yet. Please try again later.',
    'Luna ещё не готова. Пожалуйста, попробуй позже.',
  ),
  'resilience.ai_unauthorized': L10nTriple(
    'Oturum doğrulanamadı. Lütfen yeniden giriş yapıp dene.',
    'Session could not be verified. Please sign in again and try.',
    'Сессию не удалось подтвердить. Войди снова и попробуй.',
  ),
  'resilience.ai_auth_pending': L10nTriple(
    'Oturum hazırlanıyor. Bir an sonra tekrar dene.',
    'Your session is still preparing. Please try again in a moment.',
    'Сессия ещё готовится. Попробуй через мгновение.',
  ),
  'resilience.ai_app_check': L10nTriple(
    'Güvenlik doğrulaması tamamlanamadı. Biraz sonra tekrar dene.',
    'Security verification could not finish. Please try again shortly.',
    'Проверка безопасности не завершилась. Попробуй чуть позже.',
  ),
  'resilience.ai_empty': L10nTriple(
    'Yanıt bu sefer gelmedi. Tekrar denemek ister misin?',
    'No reply arrived this time. Would you like to try again?',
    'Ответ в этот раз не пришёл. Хочешь попробовать снова?',
  ),
  'resilience.ai_response': L10nTriple(
    'Yanıt alınamadı. Biraz sonra tekrar deneyebilirsin.',
    'No reply was received. You can try again in a moment.',
    'Ответ не получен. Можно попробовать через мгновение.',
  ),
  'resilience.ai_rate': L10nTriple(
    'Luna şu anda yoğun. Lütfen biraz sonra tekrar dene.',
    'Luna is busy right now. Please try again in a little while.',
    'Luna сейчас занята. Пожалуйста, попробуй чуть позже.',
  ),
  'resilience.daily_text_quota': L10nTriple(
    'Bugünkü ücretsiz AI kullanım hakkın doldu. Yeni hakların yarın yenilenecek.',
    'You have used today’s free AI allowance. It renews tomorrow.',
    'Бесплатные обращения к ИИ на сегодня закончились. Завтра они обновятся.',
  ),
  'resilience.coffee_daily_quota': L10nTriple(
    'Bugünkü kahve okuman hazır. Yeni bir okuma yarın yenilenecek.',
    'Today’s coffee reading is used. A new one renews tomorrow.',
    'Сегодняшнее чтение кофе уже готово. Новое обновится завтра.',
  ),
  'resilience.palm_daily_quota': L10nTriple(
    'Bugünkü el okumaların doldu. Yeni hakların yarın yenilenecek.',
    'Today’s palm readings are used. They renew tomorrow.',
    'Сегодняшние чтения ладони закончились. Завтра они обновятся.',
  ),
  'resilience.dream_daily_quota': L10nTriple(
    'Bugünkü rüya yorumların doldu. Yeni hakların yarın yenilenecek.',
    'Today’s dream readings are used. They renew tomorrow.',
    'Сегодняшние толкования снов закончились. Завтра они обновятся.',
  ),
  'resilience.card_draw_failed': L10nTriple(
    'Kart seçilemedi. Lütfen tekrar dene.',
    'The card could not be drawn. Please try again.',
    'Карту не удалось выбрать. Пожалуйста, попробуй снова.',
  ),
  'resilience.session_init': L10nTriple(
    'Açılım başlatılamadı. Geri dönüp tekrar dene.',
    'The spread could not start. Go back and try again.',
    'Расклад не начался. Вернись и попробуй снова.',
  ),
  'resilience.interpretation_failed': L10nTriple(
    'Yorum şu an hazırlanamadı. Biraz sonra tekrar dene.',
    'The reading could not be prepared. Try again in a moment.',
    'Толкование сейчас не готово. Попробуй через мгновение.',
  ),
  'resilience.interpretation_timeout': L10nTriple(
    'Yorum beklenenden uzun sürdü. Tekrar deneyebilirsin.',
    'The reading took longer than expected. You can try again.',
    'Толкование заняло больше обычного. Можно попробовать снова.',
  ),
  'resilience.oracle_send': L10nTriple(
    'Bağlantı koptu.\nBir daha deneyelim.',
    "The connection dropped.\nLet's try again.",
    'Связь оборвалась.\nДавай попробуем ещё раз.',
  ),
  'resilience.oracle_regen': L10nTriple(
    'Yeniden oluşturulamadı. Tekrar dene.',
    'It could not be regenerated. Try again.',
    'Не удалось создать заново. Попробуй снова.',
  ),
  'resilience.memory_empty_title': L10nTriple(
    'İlk hafızan burada yerini bulacak.',
    'Your first memory will find its place here.',
    'Твоя первая память найдёт здесь своё место.',
  ),
  'resilience.memory_empty_body': L10nTriple(
    'Luna, sohbetlerinden öğrendikçe burada nazikçe birikecek. İstediğin zaman silebilirsin.',
    'Luna will gather here gently as it learns from your conversations. You can delete it anytime.',
    'Luna будет мягко собираться здесь, учась из разговоров. Можно удалить в любой момент.',
  ),
  'resilience.chat_empty_title': L10nTriple(
    'İlk sohbetin burada yerini bulacak.',
    'Your first conversation will find its place here.',
    'Твой первый разговор найдёт здесь своё место.',
  ),
  'resilience.chat_empty_body': L10nTriple(
    'Luna ile konuşmaya başladığında geçmişin burada görünecek.',
    'When you start speaking with Luna, history will appear here.',
    'Когда начнёшь говорить с Luna, история появится здесь.',
  ),
  'resilience.bootstrap_failed': L10nTriple(
    'Uygulama açılırken küçük bir aksaklık oldu. Tekrar dene.',
    'A small pause happened while opening. Try again.',
    'При открытии произошла короткая пауза. Попробуй снова.',
  ),
  'resilience.profile_failed': L10nTriple(
    'Profil şu an açılamadı. Biraz sonra tekrar deneyebilirsin.',
    'Profile could not open right now. You can try again in a moment.',
    'Профиль сейчас не открылся. Можно попробовать через мгновение.',
  ),
  'resilience.settings_save_failed': L10nTriple(
    'Bu ayarı şu anda uygulayamadım. Bir daha deneyelim.',
    'Could not apply this setting right now. Let us try again.',
    'Не удалось применить эту настройку. Давай попробуем ещё раз.',
  ),
  'resilience.settings_load_failed': L10nTriple(
    'Ayarlar şu an açılamadı. Biraz sonra tekrar deneyebilirsin.',
    'Settings could not open right now. You can try again in a moment.',
    'Настройки сейчас не открылись. Можно попробовать через мгновение.',
  ),
  'resilience.settings_audio_apply_failed': L10nTriple(
    'Ses şu anda başlatılamadı. Lütfen tekrar dene.',
    'Sound could not start right now. Please try again.',
    'Звук сейчас не запустился. Пожалуйста, попробуй снова.',
  ),
  'resilience.reading_save_failed': L10nTriple(
    'Bu okuma kaydedilemedi. Tekrar deneyebilirsin.',
    'This reading could not be saved. You can try again.',
    'Это толкование не удалось сохранить. Можно попробовать снова.',
  ),
  'resilience.settings_notification_apply_failed': L10nTriple(
    'Bildirim zamanlaması şu anda uygulanamadı. Lütfen tekrar dene.',
    'The notification schedule could not be applied right now. Please try again.',
    'Расписание уведомлений сейчас не удалось применить. Пожалуйста, попробуй снова.',
  ),
  'auth.not_configured': L10nTriple(
    'Giriş henüz hazır değil. Lütfen daha sonra dene.',
    'Sign-in is not ready yet. Please try later.',
    'Вход ещё не готов. Пожалуйста, попробуй позже.',
  ),
  'auth.failed': L10nTriple(
    'Giriş tamamlanamadı. Bir daha deneyelim.',
    'Sign-in could not finish. Let us try again.',
    'Вход не завершился. Давай попробуем ещё раз.',
  ),
  'auth.invalid': L10nTriple(
    'Giriş bilgileri tutmadı. Kontrol edip tekrar dene.',
    'Sign-in details did not match. Check them and try again.',
    'Данные входа не совпали. Проверь и попробуй снова.',
  ),
  'auth.too_many': L10nTriple(
    'Çok fazla deneme. Biraz sonra dene.',
    'Too many attempts. Try again later.',
    'Слишком много попыток. Попробуй позже.',
  ),
  'auth.signed_out': L10nTriple(
    'Oturum kapatıldı.',
    'Signed out.',
    'Сеанс завершён.',
  ),
  'auth.sign_out_failed': L10nTriple(
    'Çıkış tamamlanamadı. Bir daha deneyelim.',
    'Sign-out could not finish. Let us try again.',
    'Выход не завершился. Давай попробуем ещё раз.',
  ),
  'auth.no_current_user': L10nTriple(
    'Silinecek bir hesap bulunamadı.',
    'No account is available to delete.',
    'Нет аккаунта для удаления.',
  ),
  'auth.requires_recent_login': L10nTriple(
    'Hesabı silmek için kimliğini yeniden doğrula.',
    'Confirm your identity again to delete the account.',
    'Подтверди личность снова, чтобы удалить аккаунт.',
  ),
  'auth.password_hint': L10nTriple(
    'Şifre',
    'Password',
    'Пароль',
  ),
  'auth.delete_failed': L10nTriple(
    'Hesap silinemedi. Yerel veriler ve hesap duruyor.',
    'The account could not be deleted. Local data and the account remain.',
    'Не удалось удалить аккаунт. Локальные данные и аккаунт сохранены.',
  ),
  'auth.sign_in_title': L10nTriple(
    'Hesabını Bağla',
    'Connect Account',
    'Привязать аккаунт',
  ),
  'auth.sign_in_subtitle': L10nTriple(
    'Keşiflerini, enerjini ve haklarını güvenle sakla.',
    'Keep your readings, energy, and access safely linked.',
    'Надёжно сохрани свои открытия, энергию и доступ.',
  ),
  'auth.sign_in_body': L10nTriple(
    'Mevcut misafir geçmişin, enerjin ve hakların bu hesaba aktarılır. İstediğin zaman misafir olarak devam edebilirsin.',
    'Your current guest history, energy, and access stay with this account. You can always continue as a guest.',
    'Текущая гостевая история, энергия и доступ сохранятся в этом аккаунте. Ты всегда можешь продолжить как гость.',
  ),
  'auth.continue_google': L10nTriple(
    'Google ile Devam Et',
    'Continue with Google',
    'Продолжить с Google',
  ),
  'auth.continue_apple': L10nTriple(
    'Apple ile Devam Et',
    'Continue with Apple',
    'Продолжить с Apple',
  ),
  'auth.linked_success': L10nTriple(
    'Hesabın bağlandı. Verilerin güvenle korundu.',
    'Your account is connected. Your data is safely preserved.',
    'Аккаунт привязан. Твои данные сохранены.',
  ),
  'auth.signed_in_success': L10nTriple(
    'Hesabına giriş yapıldı.',
    'Signed in to your account.',
    'Вход в аккаунт выполнен.',
  ),
  'auth.collision_title': L10nTriple(
    'Bu Hesap Zaten Kayıtlı',
    'Account Already Exists',
    'Аккаунт уже существует',
  ),
  'auth.collision_body': L10nTriple(
    'Bu hesap ORACLY\'de zaten kayıtlı. Mevcut hesabına geçersen o hesabın geçmişi ve bakiyesi açılır; bu cihazdaki misafir oturumu kapanır.',
    'This account is already registered in ORACLY. Switching opens that account\'s own history and balance, and closes this device\'s guest session.',
    'Этот аккаунт уже зарегистрирован в ORACLY. При переходе откроются его история и баланс, а гостевой сеанс на этом устройстве закроется.',
  ),
  'auth.collision_switch': L10nTriple(
    'Mevcut Hesaba Geç',
    'Switch to Existing Account',
    'Перейти в существующий аккаунт',
  ),
  'auth.collision_cancel': L10nTriple(
    'Vazgeç',
    'Cancel',
    'Отмена',
  ),
};
