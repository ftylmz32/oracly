/// A written sample. It is not a user reading and does not call a model.
library;

class FortunePackSampleSection {
  const FortunePackSampleSection(this.title, this.body);

  final String title;
  final String body;
}

abstract final class FortunePackSampleCopy {
  FortunePackSampleCopy._();

  static const sections = <FortunePackSampleSection>[
    FortunePackSampleSection(
      'Gözlem',
      'Fincanın sağ kenarında telve yukarı doğru incelen bir çizgi bırakmış. '
      'Çizginin ortasında kısa bir boşluk var; boşluktan sonra aynı incelik sürüyor. '
      'Tabağın ortası açık, telve kenarda toplanmış. Okuma bu kesik çizgiden başlıyor.',
    ),
    FortunePackSampleSection(
      'Tekrar eden iz',
      'Sol yanda aynı çizgi duruyor: aynı incelik, aynı yerde aynı boşluk. '
      'Sağdaki ara solda da var. Fincan iki yüzde de aynı şeyi gösteriyor; '
      'işaretler dağılmıyor, birbirini tutuyor.',
    ),
    FortunePackSampleSection(
      'Yakınlık',
      'Bu çizgi sapın karşısında koyulaşıp kısalıyor. '
      'Sapın yanında telve seyrek, kenar neredeyse boş. '
      'Ağırlık elde tutulan tarafta. Uzak kenar sakin kalıyor.',
    ),
    FortunePackSampleSection(
      'Son yansıma',
      'Kesik iki yüzde de aynı yerde; sapın karşısında koyulaşıyor, uzak kenar boş. '
      'Okuma bu üç izde kapanıyor. Fincan, aradan sonra ne olacağını yazmıyor.',
    ),
  ];
}
