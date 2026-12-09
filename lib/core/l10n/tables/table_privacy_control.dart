/// My Data / Privacy Control Center — TR / EN / RU.
library;

import '../l10n_triple.dart';

const kL10nPrivacyControl = <String, L10nTriple>{
  'privacy.control.title': L10nTriple(
    'Verilerim',
    'My Data',
    'Мои данные',
  ),
  'privacy.control.subtitle': L10nTriple(
    'Keşiflerin ve profilin bu cihazda saklanır. Luna ile sohbet veya görüntü analizi için gerekli içerik güvenli şekilde işlenebilir. Ne saklandığını gör; silmek istediğine sen karar ver.',
    'Your discoveries and profile stay on this device. Content needed for Luna chat or image analysis may be processed securely. See what is stored and choose what to remove.',
    'Открытия и профиль хранятся на этом устройстве. Содержимое для чата Luna или анализа изображений может обрабатываться безопасно. Смотри, что сохранено, и реши, что удалить.',
  ),
  'privacy.control.section.data': L10nTriple(
    'Saklanan veriler',
    'Stored data',
    'Сохранённые данные',
  ),
  'privacy.control.section.actions': L10nTriple(
    'Kontroller',
    'Controls',
    'Управление',
  ),
  'privacy.control.profile': L10nTriple(
    'Profil verisi',
    'Profile data',
    'Данные профиля',
  ),
  'privacy.control.moments': L10nTriple(
    'Favori anlar',
    'Saved moments',
    'Избранные моменты',
  ),
  'privacy.control.history': L10nTriple(
    'Keşif geçmişi',
    'Discovery history',
    'История открытий',
  ),
  'privacy.control.memory': L10nTriple(
    'Hafıza özeti',
    'Memory summary',
    'Сводка памяти',
  ),
  'privacy.control.notifications': L10nTriple(
    'Bildirim tercihi',
    'Notification preference',
    'Уведомления',
  ),
  'privacy.control.voice': L10nTriple(
    'Ses tercihi',
    'Voice preference',
    'Голос',
  ),
  'privacy.control.empty': L10nTriple(
    'Henüz paylaşılacak bir özet yok.',
    'There is no summary to share yet.',
    'Пока нет сводки для показа.',
  ),
  'privacy.control.memory.empty': L10nTriple(
    'Henüz birikmiş bir özet yok.',
    'No gathered summary yet.',
    'Пока нет собранной сводки.',
  ),
  'privacy.control.on': L10nTriple('Açık', 'On', 'Вкл.'),
  'privacy.control.off': L10nTriple('Kapalı', 'Off', 'Выкл.'),
  'privacy.control.count': L10nTriple(
    '{n} kayıt',
    '{n} items',
    '{n} записей',
  ),
  'privacy.control.clear.history': L10nTriple(
    'Keşif geçmişimi temizle',
    'Clear my discovery history',
    'Очистить историю открытий',
  ),
  'privacy.control.clear.history.sub': L10nTriple(
    'Tarot, rüya, kahve, Luna ve diğer keşif kayıtları',
    'Tarot, dreams, coffee, Luna, and other discovery records',
    'Таро, сны, кофе, Luna и другие записи открытий',
  ),
  'privacy.control.clear.favorites': L10nTriple(
    'Favorilerimi temizle',
    'Clear my favorites',
    'Очистить избранное',
  ),
  'privacy.control.clear.favorites.sub': L10nTriple(
    'Kaydettiğin favori anlar',
    'Moments you saved as favorites',
    'Моменты, которые ты сохранил',
  ),
  'privacy.control.reset.memory': L10nTriple(
    'Hafıza özetini sıfırla',
    'Reset memory summary',
    'Сбросить сводку памяти',
  ),
  'privacy.control.reset.memory.sub': L10nTriple(
    'Luna\'nın kullandığı özet ve kayıtlı notlar — keşif geçmişi kalır',
    'Summary and saved notes Luna uses — discovery history stays',
    'Сводка и заметки для Luna — история открытий остаётся',
  ),
  'privacy.control.confirm.history.title': L10nTriple(
    'Keşif geçmişini temizle?',
    'Clear discovery history?',
    'Очистить историю открытий?',
  ),
  'privacy.control.confirm.history.body': L10nTriple(
    'Kayıtlı keşifler yalnızca bu cihazdan silinir. Günlük ve favoriler etkilenmez.',
    'Saved discoveries are removed from this device only. Daily messages and favorites are not affected.',
    'Сохранённые открытия удаляются только с этого устройства. Послания дня и избранное не затрагиваются.',
  ),
  'privacy.control.confirm.favorites.title': L10nTriple(
    'Favori anları temizle?',
    'Clear favorite moments?',
    'Очистить избранные моменты?',
  ),
  'privacy.control.confirm.favorites.body': L10nTriple(
    'Kaydettiğin anlar yalnızca bu cihazdan silinir.',
    'Saved moments are removed from this device only.',
    'Сохранённые моменты удаляются только с этого устройства.',
  ),
  'privacy.control.confirm.memory.title': L10nTriple(
    'Hafıza özetini sıfırla?',
    'Reset memory summary?',
    'Сбросить сводку памяти?',
  ),
  'privacy.control.confirm.memory.body': L10nTriple(
    'Luna artık silinen özeti kullanmaz. Keşif geçmişin kalır.',
    'Luna will no longer use the deleted summary. Your discovery history stays.',
    'Luna больше не будет использовать удалённую сводку. История открытий остаётся.',
  ),
  'privacy.control.success.history': L10nTriple(
    'Keşif geçmişi temizlendi.',
    'Discovery history cleared.',
    'История открытий очищена.',
  ),
  'privacy.control.success.favorites': L10nTriple(
    'Favori anlar temizlendi.',
    'Favorite moments cleared.',
    'Избранное очищено.',
  ),
  'privacy.control.success.memory': L10nTriple(
    'Hafıza özeti sıfırlandı.',
    'Memory summary reset.',
    'Сводка памяти сброшена.',
  ),
  'privacy.control.delete.account': L10nTriple(
    'Hesabı kalıcı olarak sil',
    'Permanently delete account',
    'Удалить аккаунт навсегда',
  ),
  'privacy.control.delete.account.sub': L10nTriple(
    'Firebase hesabın ve bu cihazdaki kişisel verilerin — yalnızca geçmiş temizleme değil',
    'Your Firebase account and personal data on this device — not only clearing history',
    'Аккаунт Firebase и личные данные на устройстве — не просто очистка истории',
  ),
  'privacy.control.delete.confirm.title': L10nTriple(
    'Hesabı kalıcı olarak sil?',
    'Permanently delete account?',
    'Удалить аккаунт навсегда?',
  ),
  'privacy.control.delete.confirm.body': L10nTriple(
    'Bu işlem hesabını kalıcı olarak siler. Yerel geçmiş, favoriler, hafıza ve Premium önbelleği de temizlenir. Yalnızca yerel verileri temizlemek için yukarıdaki ayrı kontrolleri kullan.\n\nHesabını silmek App Store / Google Play aboneliğini iptal etmez; yenilemeyi durdurmak için aboneliğini mağazadan ayrıca iptal et.',
    'This permanently deletes your account. Local history, favorites, memory, and Premium cache are also cleared. To clear local data only, use the separate controls above.\n\nDeleting your account does not cancel an App Store / Google Play subscription; to stop renewal, cancel the subscription separately in the store.',
    'Это навсегда удаляет аккаунт. Также очищаются история, избранное, память и кэш Premium. Чтобы очистить только локальные данные, используй отдельные действия выше.\n\nУдаление аккаунта не отменяет подписку в App Store / Google Play; чтобы остановить продление, отмени подписку отдельно в магазине.',
  ),
  'privacy.control.delete.confirm.action': L10nTriple(
    'Hesabı sil',
    'Delete account',
    'Удалить аккаунт',
  ),
  'privacy.control.delete.success': L10nTriple(
    'Hesap silindi. Yeni bir başlangıç için hazırsın.',
    'Account deleted. You are ready for a fresh start.',
    'Аккаунт удалён. Можно начать заново.',
  ),
  'privacy.control.delete.reauth.password.title': L10nTriple(
    'Kimliğini doğrula',
    'Confirm it is you',
    'Подтверди, что это ты',
  ),
  'privacy.control.delete.reauth.password.body': L10nTriple(
    'Hesabı silmek için şifreni gir. Şifre kaydedilmez.',
    'Enter your password to delete the account. It is never saved.',
    'Введи пароль, чтобы удалить аккаунт. Он не сохраняется.',
  ),
  'privacy.control.delete.reauth.password.action': L10nTriple(
    'Doğrula ve sil',
    'Confirm and delete',
    'Подтвердить и удалить',
  ),
  'privacy.control.delete.reauth.cancel': L10nTriple(
    'Vazgeç',
    'Cancel',
    'Отмена',
  ),
  'privacy.control.delete.reauth.google': L10nTriple(
    'Google ile doğrula',
    'Confirm with Google',
    'Подтвердить через Google',
  ),
  'privacy.control.delete.reauth.apple': L10nTriple(
    'Apple ile doğrula',
    'Confirm with Apple',
    'Подтвердить через Apple',
  ),
  'privacy.control.delete.reauth.email': L10nTriple(
    'Şifre ile doğrula',
    'Confirm with password',
    'Подтвердить паролем',
  ),
  'privacy.control.delete.pending.title': L10nTriple(
    'Hesap kaldırma tamamlanmadı',
    'Account removal is incomplete',
    'Удаление аккаунта не завершено',
  ),
  'privacy.control.delete.pending.body': L10nTriple(
    'Sunucu tarafı silindi; kimlik doğrulaması hâlâ gerekiyor. Uygulama normal kullanıma açılmaz.',
    'Server data was deleted; identity confirmation is still required. The app will not open normally.',
    'Серверные данные удалены; нужна повторная проверка личности. Обычный вход закрыт.',
  ),
  'privacy.control.delete.pending.retry': L10nTriple(
    'Doğrulamayı tamamla',
    'Finish confirmation',
    'Завершить подтверждение',
  ),
  'privacy.control.delete.finalizing.title': L10nTriple(
    'Hesap temizliği tamamlanıyor',
    'Finishing account cleanup',
    'Завершение очистки аккаунта',
  ),
  'privacy.control.delete.finalizing.body': L10nTriple(
    'Eski kimlik kaldırıldı. Güvenli bir oturum kurulamadı. Ana ekran henüz açılmaz.',
    'The old identity was removed. A secure session could not be established yet. Home stays closed.',
    'Старая личность удалена. Безопасный сеанс ещё не создан. Обычный вход закрыт.',
  ),
  'privacy.control.delete.finalizing.retry': L10nTriple(
    'Oturumu kur',
    'Establish session',
    'Создать сеанс',
  ),
  'privacy.control.storage.recovery.title': L10nTriple(
    'Hesap verisi açılamıyor',
    'Account data cannot open safely',
    'Данные аккаунта недоступны',
  ),
  'privacy.control.storage.recovery.body': L10nTriple(
    'ORACLY şu anda hesap verilerinizi güvenle açamıyor.',
    'ORACLY cannot safely open your account data right now.',
    'ORACLY сейчас не может безопасно открыть данные аккаунта.',
  ),
  'privacy.control.storage.recovery.retry': L10nTriple(
    'Yeniden dene',
    'Retry',
    'Повторить',
  ),
  'privacy.control.integrity.recovery.title': L10nTriple(
    'Hesap güvenlik durumu doğrulanamadı',
    'Account safety state could not be verified',
    'Не удалось проверить безопасность аккаунта',
  ),
  'privacy.control.integrity.recovery.body': L10nTriple(
    'ORACLY şu anda hesabınızın güvenli durumunu doğrulayamıyor. Verileriniz silinmedi ve hesabınız kaldırılmadı.',
    'ORACLY cannot verify your account\'s safety state right now. Your data has not been deleted and your account has not been removed.',
    'ORACLY сейчас не может подтвердить безопасное состояние аккаунта. Ваши данные не удалены, а аккаунт не был удалён.',
  ),
  'privacy.control.integrity.recovery.retry': L10nTriple(
    'Yeniden dene',
    'Retry',
    'Повторить',
  ),
  'privacy.control.integrity.recovery.continue_deletion': L10nTriple(
    'Hesap silme işlemine devam et',
    'Continue account deletion',
    'Продолжить удаление аккаунта',
  ),
  'privacy.control.deletion_code': L10nTriple(
    'Silme kodu oluştur',
    'Create deletion code',
    'Создать код удаления',
  ),
  'privacy.control.deletion_code.sub': L10nTriple(
    'Uygulamayı kaldırırsan hesabını web sayfasından silebilmen için',
    'So you can delete your account on the web if you uninstall the app',
    'Чтобы удалить аккаунт через сайт, если удалишь приложение',
  ),
  'privacy.control.deletion_code.confirm.title': L10nTriple(
    'Yeni silme kodu oluşturulsun mu?',
    'Create a new deletion code?',
    'Создать новый код удаления?',
  ),
  'privacy.control.deletion_code.confirm.body': L10nTriple(
    'Bu kodu bilen herkes hesabını web sayfasından kalıcı olarak silebilir. Kod yalnızca bir kez gösterilir. Yeni kod oluşturursan önceki kod geçersiz olur.',
    'Anyone who knows this code can permanently delete your account on the web page. The code is shown only once. Creating a new code makes the previous one invalid.',
    'Любой, кто знает этот код, может навсегда удалить твой аккаунт на сайте. Код показывается только один раз. Новый код делает предыдущий недействительным.',
  ),
  'privacy.control.deletion_code.confirm.action': L10nTriple(
    'Kod oluştur',
    'Create code',
    'Создать код',
  ),
  'privacy.control.deletion_code.result.title': L10nTriple(
    'Silme kodun',
    'Your deletion code',
    'Твой код удаления',
  ),
  'privacy.control.deletion_code.result.body': L10nTriple(
    'Bu kodu güvenli bir yere kaydet ve kimseyle paylaşma. Uygulamayı kaldırdıktan sonra hesabını silmek istersen oracly-7f613.web.app/data-deletion sayfasında bu kodu gir. Kod bir daha gösterilmez.',
    'Save this code somewhere safe and do not share it. If you want to delete your account after uninstalling the app, enter this code at oracly-7f613.web.app/data-deletion. The code will not be shown again.',
    'Сохрани этот код в надёжном месте и никому его не сообщай. Чтобы удалить аккаунт после удаления приложения, введи код на странице oracly-7f613.web.app/data-deletion. Код больше не будет показан.',
  ),
  'privacy.control.deletion_code.copy': L10nTriple(
    'Kopyala',
    'Copy',
    'Копировать',
  ),
  'privacy.control.deletion_code.copied': L10nTriple(
    'Kod kopyalandı.',
    'Code copied.',
    'Код скопирован.',
  ),
  'privacy.control.deletion_code.done': L10nTriple(
    'Kaydettim',
    'I saved it',
    'Я сохранил(а)',
  ),
  'privacy.control.deletion_code.error': L10nTriple(
    'Kod şu anda oluşturulamadı. Lütfen daha sonra tekrar dene.',
    'The code could not be created right now. Please try again later.',
    'Сейчас не удалось создать код. Попробуй позже.',
  ),
  'privacy.control.deletion_code.busy': L10nTriple(
    'Hesap silme işlemi sürüyor; yeni kod oluşturulamaz.',
    'Account deletion is in progress; a new code cannot be created.',
    'Идёт удаление аккаунта; новый код создать нельзя.',
  ),
  'privacy.control.deletion_code.limit': L10nTriple(
    'Bugün çok fazla kod oluşturuldu. Yarın tekrar dene.',
    'Too many codes were created today. Please try again tomorrow.',
    'Сегодня создано слишком много кодов. Попробуй завтра.',
  ),
};
