/// Reading-credit purchase strings — TR / EN / RU (L10nTriple pattern).
library;

import '../../../core/l10n/l10n_triple.dart';

const kReadingCommerceStrings = <String, L10nTriple>{
  'title': L10nTriple('Fal hakkı', 'Reading credit', 'Право на гадание'),
  'closed': L10nTriple(
    'Satın alma şu anda açık değil.\nHakların hesabında durur.',
    'Purchases are not open right now.\nYour credits stay on your account.',
    'Покупки сейчас недоступны.\nТвои права остаются на аккаунте.',
  ),
  'unavailable': L10nTriple(
    'Mağaza bu ürünü henüz sunmuyor.\nSatın alma düğmesi bu yüzden yok.',
    'The store does not offer this item yet.\nThat is why there is no buy button.',
    'Магазин пока не предлагает этот товар.\nПоэтому кнопки покупки нет.',
  ),
  'coffee': L10nTriple('Kahve falı', 'Coffee reading', 'Гадание на кофе'),
  'palm': L10nTriple('El falı', 'Palm reading', 'Гадание по руке'),
  'pack': L10nTriple('3 kahve falı', '3 coffee readings', '3 гадания на кофе'),
  'buy': L10nTriple('Satın al', 'Buy', 'Купить'),
  'pending': L10nTriple(
    'Ödeme henüz tamamlanmadı.\nHak tanımlanmadı.',
    'The payment is not complete yet.\nNo credit was added.',
    'Оплата ещё не завершена.\nПраво не начислено.',
  ),
  'canceled': L10nTriple(
    'Ödeme tamamlanmadı.',
    'The payment was not completed.',
    'Оплата не завершена.',
  ),
  'failed': L10nTriple(
    'Ödemeyi şu an doğrulayamadık; hak tanımlanmadı.\nSatın alma kaydı bu hesapla bu cihazda duruyor. Bu ekranı yeniden açtığında doğrulama tekrar denenir.',
    'We could not verify the payment right now; no credit was added.\nThe purchase record stays on this device for this account. Verification is tried again when you reopen this screen.',
    'Сейчас не удалось проверить оплату; право не начислено.\nЗапись о покупке хранится на этом устройстве для этого аккаунта. Проверка повторится, когда ты снова откроешь этот экран.',
  ),
  'rejected': L10nTriple(
    'Ödeme doğrulanmadı.\nHak tanımlanmadı.',
    'The payment was not verified.\nNo credit was added.',
    'Оплата не подтверждена.\nПраво не начислено.',
  ),
  'granted': L10nTriple(
    'Hak hesabına eklendi.',
    'The credit was added to your account.',
    'Право добавлено на твой аккаунт.',
  ),
  'finish_pending': L10nTriple(
    'Hak hesabına eklendi.\nMağaza tarafındaki onay henüz tamamlanmadı; kayıt bu cihazda duruyor ve mağaza satın almayı uygulamaya yeniden ilettiğinde tamamlanır.',
    'The credit was added to your account.\nThe store-side confirmation is not finished yet; the record stays on this device and is finished when the store sends the purchase to the app again.',
    'Право добавлено на твой аккаунт.\nПодтверждение в магазине ещё не завершено; запись хранится на этом устройстве и завершится, когда магазин снова передаст покупку приложению.',
  ),
  'unverifiable': L10nTriple(
    'Bu sürüm ödemeyi doğrulayamıyor; hak tanımlanmadı.\nSatın alma kaydı bu cihazda bekliyor; doğrulama izinli mağaza sürümünde tamamlanır.',
    'This version cannot verify payments; no credit was added.\nThe purchase record waits on this device; verification completes in the approved store version.',
    'Эта версия не может проверить оплату; право не начислено.\nЗапись о покупке ждёт на этом устройстве; проверка завершится в одобренной версии из магазина.',
  ),
  'held': L10nTriple(
    'Bu cihazda sahibi belirlenemeyen eski bir satın alma kaydı var.\nBaşka bir hesaba işlenmemesi için otomatik doğrulanmadı ve bu hesaba bağlanmadı; kayıt silinmedi.\nBu ödeme senin ise destek: {support}',
    'This device has an older purchase record whose account cannot be determined.\nIt was not verified automatically and was not linked to this account, so it cannot be credited to another account; the record was not deleted.\nIf this payment is yours, contact support: {support}',
    'На этом устройстве есть старая запись о покупке, владелец которой не определён.\nОна не проверялась автоматически и не привязана к этому аккаунту, чтобы не начислить её другому аккаунту; запись не удалена.\nЕсли это твоя оплата, напиши в поддержку: {support}',
  ),
  'awaiting_store': L10nTriple(
    'Önceki satın alma işlemin mağazadan onay bekliyor; hak henüz tanımlanmadı.\nBu ürün için yeni bir satın alma başlatılmaz. Mağaza sonucu uygulamaya ilettiğinde doğrulama kendiliğinden yapılır.\nMağazanın sonuç iletmediği bir ödeme için destek: {support}',
    'Your previous purchase is waiting for the store; no credit was added yet.\nA new purchase of this item is not started. Verification runs by itself when the store sends the result to the app.\nFor a payment the store never reports, contact support: {support}',
    'Предыдущая покупка ждёт ответа магазина; право ещё не начислено.\nНовая покупка этого товара не начинается. Проверка пройдёт сама, когда магазин передаст результат приложению.\nЕсли магазин так и не сообщит об оплате, напиши в поддержку: {support}',
  ),
  'unattributed': L10nTriple(
    'Bu cihazda sahibi doğrulanamayan bir mağaza işlemi var.\nBaşka bir hesaba işlenmemesi için bu hesaba bağlanmadı, doğrulanmadı ve mağazada tamamlanmadı; kayıt silinmedi.\nBu ödeme senin ise destek: {support}',
    'This device has a store transaction whose account could not be verified.\nSo that it cannot be credited to another account, it was not linked to this account, not verified and not finished at the store; the record was not deleted.\nIf this payment is yours, contact support: {support}',
    'На этом устройстве есть операция магазина, владельца которой не удалось подтвердить.\nЧтобы её нельзя было начислить другому аккаунту, она не привязана к этому аккаунту, не проверена и не завершена в магазине; запись не удалена.\nЕсли это твоя оплата, напиши в поддержку: {support}',
  ),
  'recheck': L10nTriple('Yeniden doğrula', 'Check again', 'Проверить снова'),
  'recheck_empty': L10nTriple(
    'Mağaza bu kontrolde bekleyen bir işlem iletmedi.\nBu, ödeme yapılmadığının kanıtı değil; bekleyen kayıt silinmedi ve hak tanımlanmadı.',
    'The store did not report a waiting transaction in this check.\nThis is not proof that no payment was made; the waiting record was not deleted and no credit was added.',
    'При этой проверке магазин не сообщил об ожидающей операции.\nЭто не доказывает, что оплаты не было; ожидающая запись не удалена, право не начислено.',
  ),
  'store_unreachable': L10nTriple(
    'Mağazaya şu an ulaşılamadı; kontrol yapılamadı.\nBekleyen kayıt silinmedi ve hak tanımlanmadı. Biraz sonra yeniden doğrulamayı dene.',
    'The store could not be reached right now; the check was not done.\nThe waiting record was not deleted and no credit was added. Try checking again a little later.',
    'Сейчас не удалось связаться с магазином; проверка не выполнена.\nОжидающая запись не удалена, право не начислено. Попробуй проверить снова чуть позже.',
  ),
  'ownership_unverified': L10nTriple(
    'Bu satın alma şu an giriş yaptığın hesapla doğrulanamadı; hak tanımlanmadı.\nSatın alma kaydı bu cihazdan silinmedi ve mağazada tamamlanmadı. Bu ürün için yeniden ödeme yapmadan önce destek: {support}',
    'This purchase could not be verified for the account you are signed in with; no credit was added.\nThe purchase record was not deleted from this device and was not finished at the store. Before paying for this item again, contact support: {support}',
    'Эту покупку не удалось подтвердить для аккаунта, в который ты вошёл; право не начислено.\nЗапись о покупке не удалена с этого устройства и не завершена в магазине. Прежде чем снова платить за этот товар, напиши в поддержку: {support}',
  ),
  'not_started': L10nTriple(
    'Satın alma başlatılamadı; mağazanın ödeme ekranı açılmadı.\nBu deneme için ödeme alınmadı ve hak tanımlanmadı.',
    'The purchase could not be started; the store payment screen did not open.\nNo payment was taken for this attempt and no credit was added.',
    'Покупку не удалось начать; экран оплаты магазина не открылся.\nЗа эту попытку оплата не списана, право не начислено.',
  ),
  'release': L10nTriple(
    'Bekleyen işlemi bırak',
    'Let go of the waiting purchase',
    'Отпустить ожидающую покупку',
  ),
  'release_confirm': L10nTriple('Anladım, bırak', 'I understand, let it go', 'Понятно, отпустить'),
  'release_warning': L10nTriple(
    'Bırakırsan bu ürün için yeni bir satın alma başlatabilirsin.\nÖnceki ödeme sonradan mağazadan gelirse o da bu hesaba ayrıca işlenir; bu iki ayrı ödeme olur. Bekleyen kayıt silinmez.\nEmin değilsen önce destek: {support}',
    'If you let go, you can start a new purchase of this item.\nIf the earlier payment arrives from the store later, it is also credited to this account separately; that would be two separate payments. The waiting record is not deleted.\nIf you are not sure, contact support first: {support}',
    'Если отпустить, можно начать новую покупку этого товара.\nЕсли прежняя оплата позже придёт из магазина, она тоже будет начислена этому аккаунту отдельно; это будут две отдельные оплаты. Ожидающая запись не удаляется.\nЕсли не уверен, сначала напиши в поддержку: {support}',
  ),
  'released': L10nTriple(
    'Bekleyen işlem bırakıldı; kayıt silinmedi.\nÖnceki ödeme sonradan bu cihaza gelirse yine bu hesap için doğrulanır.',
    'The waiting purchase was let go; the record was not deleted.\nIf the earlier payment reaches this device later, it is still verified for this account.',
    'Ожидающая покупка отпущена; запись не удалена.\nЕсли прежняя оплата позже придёт на это устройство, она всё равно будет проверена для этого аккаунта.',
  ),
  'credit_needed': L10nTriple(
    'Bu fal bir hak ister.\nHakların ve mağazanın durumu bir sonraki ekranda.',
    'This reading needs a credit.\nYour credits and the store status are on the next screen.',
    'Для этого гадания нужно право.\nТвои права и состояние магазина — на следующем экране.',
  ),
  'open_credits': L10nTriple(
    'Fal haklarına bak',
    'See reading credits',
    'Посмотреть права на гадания',
  ),
  'billing_qa': L10nTriple(
    'Bu ekran yalnız QA satın alma testidir.\nGerçek fal üretilmez. Ücretli müşteri ödemesi kabul edilmez.',
    'This screen is a QA purchase test only.\nNo real reading is produced. No paid customer payment is accepted.',
    'Этот экран — только тест покупок QA.\nНастоящее гадание не создаётся. Платежи клиентов не принимаются.',
  ),
  'credits': L10nTriple(
    'Kahve hakkı: {coffee}\nEl falı hakkı: {palm}',
    'Coffee credits: {coffee}\nPalm credits: {palm}',
    'Права на кофе: {coffee}\nПрава на руку: {palm}',
  ),
};
