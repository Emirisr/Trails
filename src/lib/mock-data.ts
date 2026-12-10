import type {
  CategoryId,
  Locale,
  RouteSummary,
  TravelPlanResponse,
  VerifiedPlace,
} from "@/types/travel";
import { computeBbox, pointToRouteMetrics } from "./geo";

interface LocalizedPlaceSeed {
  id: string;
  name: string | Record<Locale, string>;
  category: CategoryId;
  address: string;
  city: string;
  country: string;
  latitude: number;
  longitude: number;
  notabilityScore?: number;
  editorialNote: Record<Locale, string>;
  tip: Record<Locale, string>;
}

const AMSTERDAM_SEEDS: LocalizedPlaceSeed[] = [
  {
    id: "ams-ons-lieve-heer",
    name: "Ons' Lieve Heer op Solder",
    category: "must_see",
    address: "Oudezijds Voorburgwal 38, 1012 GD Amsterdam",
    city: "Amsterdam",
    country: "Netherlands",
    latitude: 52.3751,
    longitude: 4.8994,
    editorialNote: {
      tr: "17. yüzyıldan kalma bir kanal evinin tavan arasına gizlenmiş üç katlı tarihi kilise, şehrin dini hoşgörü tarihini somutlaştırır.",
      en: "A remarkably preserved 17th-century clandestine church tucked inside the attic of a narrow canal house.",
    },
    tip: {
      tr: "Dar ahşap merdivenlerden en üst galeriye çıkıp org balkonunu gör.",
      en: "Climb to the top gallery for the clearest view of the Baroque altar and pipe organ.",
    },
  },
  {
    id: "ams-begijnhof",
    name: "Begijnhof",
    category: "must_see",
    address: "Gedempte Begijnensloot, 1012 RM Amsterdam",
    city: "Amsterdam",
    country: "Netherlands",
    latitude: 52.3693,
    longitude: 4.8901,
    editorialNote: {
      tr: "Spui meydanının hemen arkasında saklanan bu 14. yüzyıl avlusu, Amsterdam'ın en eski ahşap evine ve dingin bir bahçeye ev sahipliği yapar.",
      en: "A serene 14th-century inner courtyard tucked off Spui, preserving Amsterdam's oldest surviving wooden house.",
    },
    tip: {
      tr: "Avlu içindeki 34 numaralı siyah ahşap cepheli Het Houten Huys'a özellikle dikkat et.",
      en: "Look for No. 34, Het Houten Huys, and keep voices low in the residential courtyard.",
    },
  },
  {
    id: "ams-de-hallen",
    name: "De Hallen Amsterdam",
    category: "must_see",
    address: "Hannie Dankbaarpassage 47, 1053 RT Amsterdam",
    city: "Amsterdam",
    country: "Netherlands",
    latitude: 52.3669,
    longitude: 4.8682,
    editorialNote: {
      tr: "1902 yapımı tarihi tramvay deposunun bağımsız sinema, tasarım atölyeleri ve kapalı gastronomi pasajına dönüştürülmüş endüstriyel örneği.",
      en: "A 1902 brick tram depot converted into a cultural hub of independent cinema, studios, and local craft.",
    },
    tip: {
      tr: "Pasajın yüksek çelik kirişli ana holünü gezdikten sonra bitişikteki Ten Katemarkt sokağına uğra.",
      en: "Walk the vaulted brick arcade before stepping out to the adjacent Ten Katemarkt.",
    },
  },
  {
    id: "ams-winkel43",
    name: "Café Winkel 43",
    category: "eat",
    address: "Noordermarkt 43, 1015 NA Amsterdam",
    city: "Amsterdam",
    country: "Netherlands",
    latitude: 52.3797,
    longitude: 4.8857,
    editorialNote: {
      tr: "Jordaan'ın köşe başında, kıtır hamurlu ve bol tarçınlı Hollanda elmalı turtasını şehrin bir ritüeline dönüştüren klasik kafe.",
      en: "A Jordaan corner institution revered for its crisp-crusted, deeply spiced Dutch apple pie served warm.",
    },
    tip: {
      tr: "Elmalı turtayı (appeltaart) mutlaka taze çırpılmış krema (slagroom) ile iste.",
      en: "Order the appeltaart met slagroom in the morning before the Noordermarkt queue builds.",
    },
  },
  {
    id: "ams-bakkerij-wolf",
    name: "Bakkerij Wolf",
    category: "eat",
    address: "Wolvenstraat 22, 1016 EP Amsterdam",
    city: "Amsterdam",
    country: "Netherlands",
    latitude: 52.3702,
    longitude: 4.8842,
    editorialNote: {
      tr: "Ekşi mayalı ekmekleri ve katmanlı viennoiserie seçkisiyle Nine Streets'in en rafine sabah fırını.",
      en: "An artisanal Nine Streets bakery turning out slow-fermented sourdough and laminated morning pastries.",
    },
    tip: {
      tr: "Kakuleli çörek ve mevsimlik tartine sabah 09.30'dan önce taze yakalanır.",
      en: "Pick up a cardamom bun and country loaf before mid-morning sellout.",
    },
  },
  {
    id: "ams-cafe-de-klepel",
    name: "Café de Klepel",
    category: "eat",
    address: "Prinsenstraat 22, 1015 DD Amsterdam",
    city: "Amsterdam",
    country: "Netherlands",
    latitude: 52.3781,
    longitude: 4.8878,
    editorialNote: {
      tr: "Eski bir kahverengi kafe atmosferinde her gün değişen mevsimsel Fransız-Hollanda bistro menüsü sunan samimi akşam durağı.",
      en: "An intimate former brown café serving a daily changing market-driven bistro menu and natural wine list.",
    },
    tip: {
      tr: "Üç veya dört aşamalı şef menüsünü bar tezgahında yemek en keyifli deneyimdir.",
      en: "Book a counter seat and let the kitchen guide you through the four-course menu.",
    },
  },
  {
    id: "ams-lot61",
    name: "Lot61 Coffee Roasters",
    category: "drink",
    address: "Kinkerstraat 112, 1053 ED Amsterdam",
    city: "Amsterdam",
    country: "Netherlands",
    latitude: 52.3676,
    longitude: 4.8698,
    editorialNote: {
      tr: "Kendi kavurma makinesinin hemen yanında sade, odaklı ve dengeli nitelikli kahve sunan mahalle kavurucusu.",
      en: "A compact Oud-West roastery pouring crisp, small-batch filter coffee and espresso steps from the roaster.",
    },
    tip: {
      tr: "Tek kökenli pour-over veya yulaf sütlü flat white dene.",
      en: "Ask for the single-origin filter brew or a cortado at the window bench.",
    },
  },
  {
    id: "ams-brouwerij-t-ij",
    name: "Brouwerij 't IJ",
    category: "drink",
    address: "Funenkade 7, 1018 AL Amsterdam",
    city: "Amsterdam",
    country: "Netherlands",
    latitude: 52.3667,
    longitude: 4.9264,
    editorialNote: {
      tr: "Tarihi De Gooyer ahşap yel değirmeninin gölgesindeki eski hamam binasında yer alan bağımsız bira evi.",
      en: "An independent craft brewery housed in a former bathhouse directly beneath the historic De Gooyer windmill.",
    },
    tip: {
      tr: "Beşli tadım tahtasıyla IJwit ve Zatte'yi yan yana dene.",
      en: "Order the tasting flight on the terrace, starting with the citrusy IJwit.",
    },
  },
  {
    id: "ams-cafe-hoppe",
    name: "Café Hoppe",
    category: "drink",
    address: "Spui 18-20, 1012 XA Amsterdam",
    city: "Amsterdam",
    country: "Netherlands",
    latitude: 52.3688,
    longitude: 4.8894,
    editorialNote: {
      tr: "1670'ten beri kum serpilmiş ahşap zeminiyle ayakta duran, Amsterdam'ın en otantik 'bruin café' kültürü örneği.",
      en: "A sand-floored brown café operating since 1670 where locals gather for Dutch genever and draft pilsner.",
    },
    tip: {
      tr: "Geleneksel bir 'kopstootje' (küçük fıçı bira + oude genever) ile lokale katıl.",
      en: "Try a classic kopstootje—a tulip glass of oude genever paired with a cold pilsner.",
    },
  },
  {
    id: "ams-magere-brug",
    name: "Magere Brug",
    category: "viewpoint",
    address: "Kerkstraat / Amstel, 1017 GD Amsterdam",
    city: "Amsterdam",
    country: "Netherlands",
    latitude: 52.3636,
    longitude: 4.9024,
    editorialNote: {
      tr: "Amstel Nehri üzerindeki beyaz boyalı açılır kapanır ahşap köprü, akşam ışıkları yandığında şehrin en zarif su perspektifini sunar.",
      en: "The slender white wooden drawbridge over the Amstel, framing one of the city's finest dusk reflections.",
    },
    tip: {
      tr: "Alacakaranlıkta köprü ortasından güneye doğru Hermitage ve nehir hattını izle.",
      en: "Stand mid-span at blue hour as 1,200 warm bulbs illuminate the timber arches.",
    },
  },
  {
    id: "ams-adam-lookout",
    name: "A'DAM Lookout & IJ Ferry",
    category: "viewpoint",
    address: "Overhoeksplein 5, 1031 KS Amsterdam",
    city: "Amsterdam",
    country: "Netherlands",
    latitude: 52.3839,
    longitude: 4.9021,
    editorialNote: {
      tr: "Merkez İstasyon arkasından ücretsiz feribotla geçilen Noord kıyısından tarihi kanal halkasına 360 derecelik panoramik bakış.",
      en: "A sweeping 360-degree panorama across the IJ waterfront and historic canal belt, reached by free commuter ferry.",
    },
    tip: {
      tr: "Sadece teras değil, dönüşteki 3 dakikalık ücretsiz Buiksloterweg feribotu da harika bir manzara sunar.",
      en: "Time your free ferry crossing back to Centraal Station right after sunset.",
    },
  },
  {
    id: "ams-rijksmuseum",
    name: "Rijksmuseum",
    category: "museum",
    address: "Museumstraat 1, 1071 XX Amsterdam",
    city: "Amsterdam",
    country: "Netherlands",
    latitude: 52.36,
    longitude: 4.8852,
    editorialNote: {
      tr: "Hollanda Altın Çağı resmini ve mimari açıdan nefes kesen Cuypers Kütüphanesi'ni bir araya getiren ulusal sanat müzesi.",
      en: "The Dutch national museum uniting Vermeer and Rembrandt masterpieces with the soaring Cuypers Research Library.",
    },
    tip: {
      tr: "09.00 açılışında doğrudan Gallery of Honour ve ikinci kattaki Cuypers Library balkonuna yönel.",
      en: "Head straight to the Gallery of Honour at 09:00, then pause above the Cuypers Library.",
    },
  },
  {
    id: "ams-foam",
    name: "Foam Fotografiemuseum",
    category: "museum",
    address: "Keizersgracht 609, 1017 DS Amsterdam",
    city: "Amsterdam",
    country: "Netherlands",
    latitude: 52.3639,
    longitude: 4.8933,
    editorialNote: {
      tr: "Üç bitişik kanal evinin labirent benzeri odalarında çağdaş ve belgesel fotoğraf sergileri sunan uluslararası fotoğraf müzesi.",
      en: "An acclaimed photography museum set inside three interconnected canal houses with rotating contemporary exhibitions.",
    },
    tip: {
      tr: "Zemin kattaki kitapçıda nadir fotoğraf monografilerine göz at.",
      en: "Spend ten minutes in the ground-floor bookshop for independent photo monographs.",
    },
  },
  {
    id: "ams-stedelijk",
    name: "Stedelijk Museum",
    category: "museum",
    address: "Museumplein 10, 1071 DJ Amsterdam",
    city: "Amsterdam",
    country: "Netherlands",
    latitude: 52.358,
    longitude: 4.8798,
    editorialNote: {
      tr: "De Stijl, Bauhaus ve endüstriyel tasarım koleksiyonlarıyla modern sanatın kuzey Avrupa'daki en net editoryal arşivlerinden biri.",
      en: "A crisp benchmark for modern art, De Stijl, and industrial design housed behind a sculptural white facade.",
    },
    tip: {
      tr: "Gerrit Rietveld mobilyaları ve grafik tasarım odasını kaçırma.",
      en: "Do not miss the permanent design wing featuring Rietveld furniture and Dutch typography.",
    },
  },
  {
    id: "ams-negen-straatjes",
    name: "De Negen Straatjes",
    category: "shopping",
    address: "Reestraat / Berenstraat, 1016 DN Amsterdam",
    city: "Amsterdam",
    country: "Netherlands",
    latitude: 52.3708,
    longitude: 4.8835,
    editorialNote: {
      tr: "Herengracht ile Prinsengracht arasındaki dokuz dar sokakta bağımsız optikçiler, plakçılar ve Hollanda tasarım butikleri sıralanır.",
      en: "Nine cross-streets linking the main canals, lined with independent bookshops, vintage boutiques, and local ateliers.",
    },
    tip: {
      tr: "Hafta içi 11.00 civarı vitrinlerin yeni açıldığı sakin saatlerde dolaş.",
      en: "Browse late weekday mornings when independent shops open and foot traffic is light.",
    },
  },
  {
    id: "ams-noordermarkt",
    name: "Noordermarkt & Lindengracht",
    category: "shopping",
    address: "Noordermarkt, 1015 MV Amsterdam",
    city: "Amsterdam",
    country: "Netherlands",
    latitude: 52.3792,
    longitude: 4.8862,
    editorialNote: {
      tr: "Cumartesi günleri organik üretici tezgahlarına, pazartesileri ise antika ve tekstil seçkisine dönüşen tarihi meydan pazarı.",
      en: "A historic square hosting an organic farmers' market on Saturdays and a treasure-filled vintage market on Mondays.",
    },
    tip: {
      tr: "Pazartesi sabahı 09.00-13.00 arası ikinci el keten, seramik ve baskı bulmak için en doğru zaman.",
      en: "Visit Monday morning for antique ceramics, linen, and mid-century ephemera.",
    },
  },
];

const EDIRNE_OSLO_FALLBACK_COORDS: [number, number][] = [
  [26.5557, 41.6771], // Edirne
  [24.7453, 42.1354], // Plovdiv
  [23.3219, 42.6977], // Sofia
  [21.8958, 43.3209], // Nis
  [20.4489, 44.7866], // Belgrade
  [19.8335, 45.2671], // Novi Sad
  [19.0402, 47.4979], // Budapest
  [17.1077, 48.1486], // Bratislava
  [16.3738, 48.2082], // Vienna
  [16.6068, 49.1951], // Brno
  [14.4378, 50.0755], // Prague
  [13.7373, 51.0504], // Dresden
  [13.405, 52.52], // Berlin
  [10.0007, 53.5511], // Hamburg
  [12.5683, 55.6761], // Copenhagen
  [13.0038, 55.605], // Malmo
  [11.9746, 57.7089], // Gothenburg
  [10.7522, 59.9139], // Oslo
];

const EDIRNE_OSLO_SEEDS: LocalizedPlaceSeed[] = [
  {
    id: "eo-selimiye",
    name: { tr: "Selimiye Camii", en: "Selimiye Mosque" },
    category: "must_see",
    address: "Meydan Mah., Mimar Sinan Cd., 22020 Edirne",
    city: "Edirne",
    country: "Turkey",
    latitude: 41.6781,
    longitude: 26.5594,
    editorialNote: {
      tr: "Mimar Sinan'ın 'ustalık eserim' dediği kusursuz kubbe geometrisiyle Avrupa yolculuğuna mimari bir başlangıç noktası.",
      en: "Mimar Sinan's 16th-century masterpiece of dome engineering—an unforgettable architectural starting line for the drive north.",
    },
    tip: {
      tr: "Sabah ışığında ana kubbe altındaki müezzin mahfilinin akustiğini ve ters lale motifini gör.",
      en: "Step beneath the central dome early in the morning before heading to the border.",
    },
  },
  {
    id: "eo-kapana-plovdiv",
    name: { tr: "Kapana Sanat Mahallesi", en: "Kapana Creative District" },
    category: "shopping",
    address: "ul. Hristo Dyukmedzhiev, 4000 Plovdiv",
    city: "Plovdiv",
    country: "Bulgaria",
    latitude: 42.1486,
    longitude: 24.7495,
    editorialNote: {
      tr: "Eski zanaatkar sokaklarının bağımsız seramik atölyeleri, kitapçılar ve yerel tasarım dükkanlarıyla canlandığı yaya bölgesi.",
      en: "A pedestrian lattice of former artisan workshops reborn with independent design boutiques and print studios.",
    },
    tip: {
      tr: "Balkanlar'ın en eski yerleşimlerinden Eski Şehir taş sokaklarına geçmeden önce burada kısa bir yürüyüş yap.",
      en: "Browse the ceramics studios before climbing into the cobbled Old Town.",
    },
  },
  {
    id: "eo-sofia-dabov",
    name: "Dabov Specialty Coffee",
    category: "drink",
    address: "ul. Lyuben Karavelov 58, 1142 Sofia",
    city: "Sofia",
    country: "Bulgaria",
    latitude: 42.6884,
    longitude: 23.3257,
    editorialNote: {
      tr: "Balkanlar'ın öncü mikro kahve kavurucularından biri; uzun sınır geçişi sonrası zihin açan temiz demlemeler sunar.",
      en: "One of the Balkans' pioneering specialty roasters, pouring competition-grade filter brews ideal after the border crossing.",
    },
    tip: {
      tr: "Mevsimlik Etiyopya V60 demlemesi ile yola devam etmek için çekirdek paketi al.",
      en: "Ask for the seasonal pour-over and pick up a bag of whole beans for the road.",
    },
  },
  {
    id: "eo-belgrade-kalemegdan",
    name: { tr: "Kalemegdan Kalesi", en: "Kalemegdan Fortress" },
    category: "viewpoint",
    address: "Kalemegdan bb, 11000 Belgrade",
    city: "Belgrade",
    country: "Serbia",
    latitude: 44.823,
    longitude: 20.4503,
    editorialNote: {
      tr: "Sava ve Tuna nehirlerinin birleşimini yüksek surlardan izleyen Belgrad kalesi, rotanın ilk büyük nehir panoramasıdır.",
      en: "Belgrade's historic citadel overlooking the confluence of the Sava and Danube rivers.",
    },
    tip: {
      tr: "Pobednik heykeli terasından gün batımında iki nehrin renk geçişini izle.",
      en: "Walk out to the Victor Monument terrace at dusk for the clearest view of the confluence.",
    },
  },
  {
    id: "eo-budapest-stand25",
    name: "Stand25 Bisztró",
    category: "eat",
    address: "Attila út 10, 1013 Budapest",
    city: "Budapest",
    country: "Hungary",
    latitude: 47.4959,
    longitude: 19.0355,
    editorialNote: {
      tr: "Geleneksel Macar gulaşını ve mangalica mutfağını gereksiz süsten arındırıp kusursuz tekniğe taşıyan çağdaş bistro.",
      en: "A razor-sharp modern Hungarian bistro elevating classics like goulash and rakott krumpli without pretension.",
    },
    tip: {
      tr: "Gulaş çorbası ve somlói galuska için öğle servisine önceden yer ayırt.",
      en: "Reserve lunch ahead for the signature goulash soup and layered somlói dessert.",
    },
  },
  {
    id: "eo-budapest-fishermans",
    name: { tr: "Balıkçı Tabyası (Halászbástya)", en: "Fisherman's Bastion (Halászbástya)" },
    category: "viewpoint",
    address: "Szentháromság tér, 1014 Budapest",
    city: "Budapest",
    country: "Hungary",
    latitude: 47.5022,
    longitude: 19.0348,
    editorialNote: {
      tr: "Buda tepesinden Tuna Nehri'ne ve Parlamento binasının neo-gotik cephesine bakan kireçtaşı kemerli seyir terası.",
      en: "Pale limestone colonnades high above the Danube framing the Parliament building across the water.",
    },
    tip: {
      tr: "Kalabalıktan tamamen uzak bir çerçeve için 07.30'dan önce alt teras kemerlerinden bak.",
      en: "Visit before 08:00 to photograph the symmetrical arches in quiet morning light.",
    },
  },
  {
    id: "eo-vienna-kunsthistorisches",
    name: { tr: "Viyana Sanat Tarihi Müzesi", en: "Kunsthistorisches Museum" },
    category: "museum",
    address: "Maria-Theresien-Platz, 1010 Vienna",
    city: "Vienna",
    country: "Austria",
    latitude: 48.2038,
    longitude: 16.3618,
    editorialNote: {
      tr: "Bruegel'in dünyadaki en kapsamlı seçkisine ve mermer kubbeli görkemli ana salona ev sahipliği yapan imparatorluk müzesi.",
      en: "Vienna's grand imperial museum housing the world's finest Bruegel collection inside an opulent marble hall.",
    },
    tip: {
      tr: "Üst kattaki kubbeli müze kafesinde kısa bir kahve molası ver.",
      en: "Pause beneath the central cupola at the museum café between painting galleries.",
    },
  },
  {
    id: "eo-vienna-cafe-hawelka",
    name: "Café Hawelka",
    category: "drink",
    address: "Dorotheergasse 6, 1010 Vienna",
    city: "Vienna",
    country: "Austria",
    latitude: 48.2082,
    longitude: 16.3694,
    editorialNote: {
      tr: "1939'dan beri aynı ahşap lambri ve kadife koltuklarla Viyana kahvehane geleneğini sürdüren edebiyat durağı.",
      en: "An untouched 1939 Viennese coffeehouse of worn velvet booths, newspapers, and marble tables.",
    },
    tip: {
      tr: "Geleneksel Melange kahve ve akşam 20.00'den sonra fırından çıkan sıcak Buchteln iste.",
      en: "Order a classic Melange and, if staying past 20:00, freshly baked warm Buchteln.",
    },
  },
  {
    id: "eo-prague-letna",
    name: { tr: "Letná Parkı ve Seyir Terası", en: "Letná Park & Hanavský Pavilion" },
    category: "viewpoint",
    address: "Letenské sady, 170 00 Prague",
    city: "Prague",
    country: "Czechia",
    latitude: 50.0941,
    longitude: 14.4139,
    editorialNote: {
      tr: "Vltava Nehri üzerindeki köprülerin tek bir hat boyunca sıralandığı, Prag'ın en sakin ve geniş panoramik yamacı.",
      en: "A leafy bluff offering the iconic aligned perspective of Prague's Vltava bridges far from Old Town crowds.",
    },
    tip: {
      tr: "Kastanyalı ağaçların altındaki park yürüyüş yolundan doğu ucuna doğru yürü.",
      en: "Walk east along the ridge path toward the Metronome for the best bridge alignment.",
    },
  },
  {
    id: "eo-prague-lokal",
    name: "Lokál Dlouhááá",
    category: "eat",
    address: "Dlouhá 33, 110 00 Prague",
    city: "Prague",
    country: "Czechia",
    latitude: 50.0906,
    longitude: 14.4256,
    editorialNote: {
      tr: "Pastörize edilmemiş tank Pilsner ve sade Çek ev yemekleriyle Prag'ın en güvenilir modern pub-lokantası.",
      en: "A crisp, timber-paneled Czech pub serving unpasteurized tank Pilsner and honest traditional plates.",
    },
    tip: {
      tr: "Kızarmış peynir (smažený sýr) veya dana svíčková yanına soğuk 'hladinka' döküm iste.",
      en: "Order svíčková alongside a fresh 'hladinka' pour from the copper tanks.",
    },
  },
  {
    id: "eo-berlin-neues-museum",
    name: "Neues Museum",
    category: "museum",
    address: "Bodestraße 1-3, 10178 Berlin",
    city: "Berlin",
    country: "Germany",
    latitude: 52.5202,
    longitude: 13.3977,
    editorialNote: {
      tr: "David Chipperfield'ın savaş izlerini silmeden yaptığı zarif restorasyonun içinde Nefertiti büstünü barındıran mimari başyapıt.",
      en: "David Chipperfield's restrained restoration uniting preserved war scars with ancient Egyptian treasures including Nefertiti.",
    },
    tip: {
      tr: "Ana merdiven holündeki ham tuğla ve prekast beton geçişini dikkatle incele.",
      en: "Take time on the monumental main staircase where new concrete meets 19th-century brick.",
    },
  },
  {
    id: "eo-berlin-bonanza",
    name: "Bonanza Coffee Roasters",
    category: "drink",
    address: "Adalbertstraße 70, 10999 Berlin",
    city: "Berlin",
    country: "Germany",
    latitude: 52.5015,
    longitude: 13.4193,
    editorialNote: {
      tr: "Kreuzberg arka avlusunda minimalist iç mekanı ve hafif kavrum profiliyle Avrupa üçüncü dalga kahvesinin mihenk taşı.",
      en: "A serene Kreuzberg courtyard roastery that helped define Europe's light-roast specialty coffee movement.",
    },
    tip: {
      tr: "Avludaki güneşli banklarda hafif kavrum filtre kahve eşliğinde uzun sürüşe mola ver.",
      en: "Grab a light-roast filter brew and sit in the quiet back courtyard.",
    },
  },
  {
    id: "eo-hamburg-elbphilharmonie",
    name: "Elbphilharmonie Plaza",
    category: "must_see",
    address: "Platz der Deutschen Einheit 4, 20457 Hamburg",
    city: "Hamburg",
    country: "Germany",
    latitude: 53.5413,
    longitude: 9.9841,
    editorialNote: {
      tr: "Tarihi tuğla kakao deposunun üzerine oturan dalgalı cam konser salonu, liman endüstrisi ile çağdaş mimariyi buluşturur.",
      en: "Herzog & de Meuron's wave-like glass concert hall rising above a 1960s brick cocoa warehouse in HafenCity.",
    },
    tip: {
      tr: "82 metrelik kavisli yürüyen merdivenle çıkılan halka açık Plaza terasından limanı 360° gez.",
      en: "Ride the curved Tube escalator up to the public Plaza for a full walk around the harbor.",
    },
  },
  {
    id: "eo-cph-torvehallerne",
    name: "TorvehallerneKBH",
    category: "eat",
    address: "Frederiksborggade 21, 1362 Copenhagen",
    city: "Copenhagen",
    country: "Denmark",
    latitude: 55.6838,
    longitude: 12.5697,
    editorialNote: {
      tr: "İki cam pavilyon altında smørrebrød, taze deniz ürünleri ve İskandinav fırın kültürünü bir araya getiren gastronomi pazarı.",
      en: "Twin glass market halls showcasing open-faced smørrebrød, Nordic seafood, and precision bakeries.",
    },
    tip: {
      tr: "Hallernes Smørrebrød tezgahından ringa balıklı veya karidesli çavdar ekmeği seç.",
      en: "Pair a classic herring smørrebrød with a coffee from Coffee Collective inside the hall.",
    },
  },
  {
    id: "eo-cph-jaegersborggade",
    name: "Jægersborggade",
    category: "shopping",
    address: "Jægersborggade, 2200 Copenhagen",
    city: "Copenhagen",
    country: "Denmark",
    latitude: 55.6934,
    longitude: 12.5439,
    editorialNote: {
      tr: "Nørrebro'da el yapımı seramikçiler, mikro karamel atölyeleri ve bağımsız tasarım mağazalarıyla bezeli tek blokluk seçkin sokak.",
      en: "A human-scaled Nørrebro street packed with ceramicists, independent jewelry makers, and Nordic vinyl shops.",
    },
    tip: {
      tr: "Inge Vincents'in kağıt inceliğindeki porselen atölyesine mutlaka uğra.",
      en: "Step into Inge Vincents' studio to see paper-thin porcelain vessels made on site.",
    },
  },
  {
    id: "eo-gothenburg-haga",
    name: "Haga Nygata",
    category: "must_see",
    address: "Haga Nygata, 411 22 Gothenburg",
    city: "Gothenburg",
    country: "Sweden",
    latitude: 57.6981,
    longitude: 11.9585,
    editorialNote: {
      tr: "19. yüzyıl 'landshövdingehus' ahşap-taş binalarıyla çevrili yaya caddesi, İsveç fika kültürünün en dingin adresidir.",
      en: "A cobblestoned 19th-century quarter of timber-topped townhouses and unhurried Swedish fika cafés.",
    },
    tip: {
      tr: "Café Husaren'de tarçınlı kanelbulle eşliğinde Oslo öncesi son mola ver.",
      en: "Pause for a warm kanelbulle and black filter coffee before the final drive into Norway.",
    },
  },
  {
    id: "eo-oslo-opera",
    name: { tr: "Oslo Opera Binası", en: "Oslo Opera House" },
    category: "must_see",
    address: "Kirsten Flagstads plass 1, 0150 Oslo",
    city: "Oslo",
    country: "Norway",
    latitude: 59.9075,
    longitude: 10.7531,
    editorialNote: {
      tr: "Oslofjord sularından eğimli beyaz Carrara mermeriyle yükselen ve çatısında yürünebilen Snøhetta imzalı ikonik yapı.",
      en: "Snøhetta's angled white Carrara marble landmark rising directly from the Oslofjord with a walkable roof.",
    },
    tip: {
      tr: "Eğimli mermer çatıdan tepeye yürüyüp fiyort ve Munch Müzesi hattını izle.",
      en: "Walk all the way up the sloping marble roof for clear views over the fjord.",
    },
  },
  {
    id: "eo-oslo-nasjonalmuseet",
    name: "Nasjonalmuseet",
    category: "museum",
    address: "Brynjulf Bulls plass 3, 0250 Oslo",
    city: "Oslo",
    country: "Norway",
    latitude: 59.9114,
    longitude: 10.7279,
    editorialNote: {
      tr: "İskandinavya'nın en büyük sanat ve mimari müzesi; Edvard Munch salonundan Norveç tasarım arşivine uzanan berrak bir seçki sunar.",
      en: "The Nordic region's largest art and architecture museum, home to Edvard Munch's Scream and Norwegian design archives.",
    },
    tip: {
      tr: "En üst kattaki buzlu cam cepheli Light Hall (Lyshallen) sergi mekanını gör.",
      en: "Head up to the luminous top-floor Light Hall before visiting Room 18 for Munch.",
    },
  },
];

const ISTANBUL_SEEDS: LocalizedPlaceSeed[] = [
  {
    id: "ist-hagia-sophia",
    name: { tr: "Ayasofya-i Kebir Cami-i Şerifi", en: "Hagia Sophia" },
    category: "must_see",
    address: "Sultan Ahmet, Ayasofya Meydanı No:1, 34122 Fatih, İstanbul",
    city: "İstanbul",
    country: "Turkey",
    latitude: 41.0086,
    longitude: 28.9802,
    notabilityScore: 62,
    editorialNote: {
      tr: "537 yılında inşa edilen devasa kubbesiyle Bizans ve Osmanlı mimarisinin bin beş yüz yıllık ortak başyapıtı.",
      en: "Completed in 537 AD, this monumental domed sanctuary stands at the crossroads of Byzantine and Ottoman architectural history.",
    },
    tip: {
      tr: "Sabah açılış saatinde gelerek üst galeri katındaki altın mozaikleri sakin atmosferde incele.",
      en: "Arrive right at opening to explore the upper gallery mosaics before peak midday crowds.",
    },
  },
  {
    id: "ist-topkapi",
    name: { tr: "Topkapı Sarayı", en: "Topkapi Palace" },
    category: "museum",
    address: "Cankurtaran, 34122 Fatih, İstanbul",
    city: "İstanbul",
    country: "Turkey",
    latitude: 41.0115,
    longitude: 28.9834,
    notabilityScore: 61,
    editorialNote: {
      tr: "Dört yüzyıl boyunca Osmanlı İmparatorluğu'nun yönetim merkezi olmuş, dört avlulu saray kompleksi, Harem ve Hazine koleksiyonu.",
      en: "The sprawling four-courtyard imperial palace of the Ottoman sultans, housing the Harem, Treasury, and Bosphorus-facing pavilions.",
    },
    tip: {
      tr: "Harem bölümünü mutlaka ekle ve dördüncü avludaki Bağdat Köşkü terasından Haliç ile Boğaz birleşimini izle.",
      en: "Include the Harem ticket and linger on the Fourth Courtyard terrace overlooking the Golden Horn and Bosphorus.",
    },
  },
  {
    id: "ist-blue-mosque",
    name: { tr: "Sultanahmet Camii", en: "Blue Mosque" },
    category: "must_see",
    address: "Binbirdirek, At Meydanı Cd. No:10, 34122 Fatih, İstanbul",
    city: "İstanbul",
    country: "Turkey",
    latitude: 41.0054,
    longitude: 28.9768,
    notabilityScore: 60,
    editorialNote: {
      tr: "Altı minaresi ve iç mekanını süsleyen 20 bini aşkın mavi İznik çinisiyle İstanbul silüetinin simge yapısı.",
      en: "An early 17th-century Ottoman landmark famed for its six slender minarets and over 20,000 handmade blue Iznik tiles.",
    },
    tip: {
      tr: "Namaz vakitleri dışındaki ziyaret saatlerini gözetip geniş dış avlusundan altı minareli silüeti fotoğrafla.",
      en: "Visit outside prayer times and pause in the spacious marble courtyard to frame the cascading domes.",
    },
  },
  {
    id: "ist-basilica-cistern",
    name: { tr: "Yerebatan Sarnıcı", en: "Basilica Cistern" },
    category: "must_see",
    address: "Alemdar, Yerebatan Cd. 1/3, 34110 Fatih, İstanbul",
    city: "İstanbul",
    country: "Turkey",
    latitude: 41.0084,
    longitude: 28.9779,
    notabilityScore: 59,
    editorialNote: {
      tr: "336 mermer sütunu ve Medusa başlarıyla 6. yüzyıldan kalma büyüleyici yeraltı Bizans su sarnıcı.",
      en: "An atmospheric 6th-century subterranean Byzantine water reservoir supported by 336 ancient marble columns.",
    },
    tip: {
      tr: "Sarnıcın kuzeybatı ucundaki ters ve yan yerleştirilmiş iki antik Medusa sütun kaidesini kaçırma.",
      en: "Follow the elevated walkway to the far northwest corner to see the two carved Medusa column bases.",
    },
  },
  {
    id: "ist-grand-bazaar",
    name: { tr: "Kapalıçarşı", en: "Grand Bazaar" },
    category: "shopping",
    address: "Beyazıt, Kalpakçılar Cd., 34126 Fatih, İstanbul",
    city: "İstanbul",
    country: "Turkey",
    latitude: 41.0107,
    longitude: 28.9681,
    notabilityScore: 59,
    editorialNote: {
      tr: "1461'de temelleri atılan, 60'tan fazla tonozlu sokağı ve tarihi hanlarıyla dünyanın en eski kapalı çarşılarından biri.",
      en: "Founded in 1461, one of the world's oldest covered markets with over 60 vaulted alleys, jewelers, and historic khans.",
    },
    tip: {
      tr: "Ana caddeden yan koridorlara sapıp Cevahir Bedesteni ve Zincirli Han avlusunu gör.",
      en: "Step off the main Kalpakçılar axis into the quiet inner courtyards of Zincirli Han and Cevahir Bedesten.",
    },
  },
  {
    id: "ist-spice-bazaar",
    name: { tr: "Mısır Çarşısı", en: "Spice Bazaar" },
    category: "shopping",
    address: "Rüstem Paşa, Erzak Ambarı Sk. No:92, 34116 Fatih, İstanbul",
    city: "İstanbul",
    country: "Turkey",
    latitude: 41.0165,
    longitude: 28.9705,
    notabilityScore: 58,
    editorialNote: {
      tr: "1664'ten bu yana baharat, bitki çayı, lokum ve kurutulmuş Anadolu ürünleriyle Eminönü'nün kalbinde yaşayan L planlı tarihi çarşı.",
      en: "Eminönü's aromatic 17th-century L-shaped market hall brimming with saffron, Turkish delight, teas, and Anatolian spices.",
    },
    tip: {
      tr: "Çarşı çıkışında hemen bitişikteki Rüstem Paşa Camii'nin İznik çinili iç mekanına uğra.",
      en: "Pair your visit with the neighboring Rüstem Paşa Mosque, celebrated for its dense floral Iznik tilework.",
    },
  },
  {
    id: "ist-galata-tower",
    name: { tr: "Galata Kulesi", en: "Galata Tower" },
    category: "viewpoint",
    address: "Bereketzade, Galata Kulesi Sk., 34421 Beyoğlu, İstanbul",
    city: "İstanbul",
    country: "Turkey",
    latitude: 41.0256,
    longitude: 28.9741,
    notabilityScore: 60,
    editorialNote: {
      tr: "1348 yılında Cenevizliler tarafından inşa edilen silindirik taş kule, Tarihi Yarımada ve Boğaz'a 360 derecelik kesintisiz manzara sunar.",
      en: "Built by the Genoese in 1348, this medieval stone watchtower delivers a sweeping 360-degree panorama over the Golden Horn and Bosphorus.",
    },
    tip: {
      tr: "Gün batımı ışığı için geç öğleden sonra çık; inişte Büyük Hendek ve Galip Dede sokaklarına yürüyerek devam et.",
      en: "Climb in late afternoon for golden light across the minarets of the Historic Peninsula.",
    },
  },
  {
    id: "ist-archaeology-museums",
    name: { tr: "İstanbul Arkeoloji Müzeleri", en: "Istanbul Archaeology Museums" },
    category: "museum",
    address: "Cankurtaran, Osman Hamdi Bey Yokuşu, 34122 Fatih, İstanbul",
    city: "İstanbul",
    country: "Turkey",
    latitude: 41.0117,
    longitude: 28.9813,
    notabilityScore: 57,
    editorialNote: {
      tr: "İskender Lahdi, Kadeş Antlaşması tableti ve Çinili Köşk'ü barındıran, Türkiye'nin ilk ve en kapsamlı arkeoloji müze kompleksi.",
      en: "Three landmark museum buildings holding the Alexander Sarcophagus, the Treaty of Kadesh tablet, and the 1472 Tiled Kiosk.",
    },
    tip: {
      tr: "Topkapı Sarayı'nın ilk avlusundan aşağı yürüyerek tek seferde kolayca gezilebilir.",
      en: "Easily paired with Topkapi Palace—step directly downhill from the First Courtyard.",
    },
  },
  {
    id: "ist-dolmabahce",
    name: { tr: "Dolmabahçe Sarayı", en: "Dolmabahçe Palace" },
    category: "museum",
    address: "Vişnezade, Dolmabahçe Cd., 34357 Beşiktaş, İstanbul",
    city: "İstanbul",
    country: "Turkey",
    latitude: 41.0391,
    longitude: 29.0005,
    notabilityScore: 58,
    editorialNote: {
      tr: "19. yüzyılda Boğaz kıyısına kurulan, 4.5 tonluk kristal avizesi ve Atatürk'ün son günlerini geçirdiği odasıyla simgesel saray.",
      en: "A grand 19th-century Bosphorus waterfront palace combining Baroque elegance with Ottoman imperial ceremony.",
    },
    tip: {
      tr: "Pazartesi kapalıdır; deniz kenarındaki mermer kapı ve Muayede Salonu gezinin en çarpıcı noktalarıdır.",
      en: "Closed Mondays; allow 90 minutes for the Ceremonial Hall and waterfront gardens.",
    },
  },
  {
    id: "ist-gulhane",
    name: { tr: "Gülhane Parkı", en: "Gülhane Park" },
    category: "viewpoint",
    address: "Cankurtaran, Kennedy Cd., 34122 Fatih, İstanbul",
    city: "İstanbul",
    country: "Turkey",
    latitude: 41.0133,
    longitude: 28.9812,
    notabilityScore: 55,
    editorialNote: {
      tr: "Topkapı Sarayı'nın eski dış bahçesi olan asırlık çınarlı tarihi park, Sarayburnu ucunda Boğaz ve Marmara'ya açılır.",
      en: "The historic outer garden of Topkapi Palace, shaded by centuries-old plane trees leading out toward Sarayburnu.",
    },
    tip: {
      tr: "Ana yürüyüş yolunun sonundaki Sarayburnu terasından Boğaz girişini ve Kız Kulesi hattını izle.",
      en: "Walk to the northern Setüstü terrace at the park's tip for crisp views over the Bosphorus mouth.",
    },
  },
  {
    id: "ist-pera-museum",
    name: { tr: "Pera Müzesi", en: "Pera Museum" },
    category: "museum",
    address: "Asmalı Mescit, Meşrutiyet Cd. No:65, 34430 Beyoğlu, İstanbul",
    city: "İstanbul",
    country: "Turkey",
    latitude: 41.0318,
    longitude: 28.975,
    notabilityScore: 56,
    editorialNote: {
      tr: "Osman Hamdi Bey'in 'Kaplumbağa Terbiyecisi' tablosuna ve seçkin Oryantalist resim koleksiyonuna ev sahipliği yapan Beyoğlu sanat müzesi.",
      en: "An intimate Beyoğlu art museum renowned for Osman Hamdi Bey's 'The Tortoise Trainer' and Ottoman-era paintings.",
    },
    tip: {
      tr: "İkinci kattaki Kesişen Dünyalar salonunu gezdikten sonra İstiklal Caddesi'ne 2 dakikada çıkabilirsin.",
      en: "Head straight to the second-floor Orientalist Painting collection before strolling onto İstiklal Avenue.",
    },
  },
  {
    id: "ist-sultanahmet-koftecisi",
    name: { tr: "Tarihî Sultanahmet Köftecisi", en: "Tarihî Sultanahmet Köftecisi (1920)" },
    category: "eat",
    address: "Alemdar, Divan Yolu Cd. No:12, 34110 Fatih, İstanbul",
    city: "İstanbul",
    country: "Turkey",
    latitude: 41.0083,
    longitude: 28.976,
    notabilityScore: 56,
    editorialNote: {
      tr: "1920'den beri aynı sade menüyle ızgara köfte, piyaz ve irmik helvası sunan Tarihi Yarımada'nın en bilinen klasik lokantası.",
      en: "Operating since 1920 on Divan Yolu, Istanbul's iconic institution for grilled meatballs, white-bean piyaz, and semolina halva.",
    },
    tip: {
      tr: "Köfte yanına acı biber sosu, piyaz ve tatlı olarak irmik helvası sipariş et.",
      en: "Pair the classic grilled köfte with piyaz salad and finish with warm semolina halva.",
    },
  },
  {
    id: "ist-haci-abdullah",
    name: { tr: "Hacı Abdullah Lokantası", en: "Hacı Abdullah Lokantası (1888)" },
    category: "eat",
    address: "Hüseyinağa, Atıf Yılmaz Cd. No:9/A, 34435 Beyoğlu, İstanbul",
    city: "İstanbul",
    country: "Turkey",
    latitude: 41.0355,
    longitude: 28.9794,
    notabilityScore: 55,
    editorialNote: {
      tr: "1888'den beri Osmanlı-Türk saray ve esnaf mutfağının zeytinyağlılarını, kuzu tandırını ve kompostolarını yaşatan Beyoğlu klasiği.",
      en: "A heritage 1888 Beyoğlu dining room celebrated for classic Ottoman stews, olive-oil dishes, and house-made fruit compotes.",
    },
    tip: {
      tr: "Girişteki cam vitrinden günlük zeytinyağlıları ve mevsim kompostosunu seçerek masanı kur.",
      en: "Choose seasonal olive-oil starters and slow-cooked lamb dishes directly from the front display counter.",
    },
  },
  {
    id: "ist-hafiz-mustafa",
    name: { tr: "Hafız Mustafa 1864 (Sirkeci)", en: "Hafız Mustafa 1864 (Sirkeci)" },
    category: "drink",
    address: "Hobyar, Hamidiye Cd. No:84, 34112 Fatih, İstanbul",
    city: "İstanbul",
    country: "Turkey",
    latitude: 41.0148,
    longitude: 28.9748,
    notabilityScore: 55,
    editorialNote: {
      tr: "1864'ten bu yana Türk kahvesi, sütlü tatlılar, künefe ve el yapımı lokumlarıyla tanınan tarihi Sirkeci tatlıcısı.",
      en: "A storied 1864 Sirkeci confectionery and tea house famed for Turkish coffee, sütlaç, künefe, and artisanal lokum.",
    },
    tip: {
      tr: "Eminönü-Sultanahmet yürüyüşü arasında kumda Türk kahvesi ve fıstıklı baklava veya kazandibi molası ver.",
      en: "Stop in for sand-brewed Turkish coffee alongside warm künefe or baked rice pudding.",
    },
  },
  {
    id: "ist-salt-galata",
    name: "SALT Galata",
    category: "museum",
    address: "Bankalar Cd. No:11, 34420 Beyoğlu, İstanbul",
    city: "İstanbul",
    country: "Turkey",
    latitude: 41.0239,
    longitude: 28.9735,
    notabilityScore: 55,
    editorialNote: {
      tr: "Alexandre Vallaury tasarımı 1892 Osmanlı Bankası binasında çağdaş sergiler, tasarım kütüphanesi ve Osmanlı Bankası Müzesi.",
      en: "A monumental 1892 Ottoman Bank building housing contemporary exhibitions, an architecture library, and archive vaults.",
    },
    tip: {
      tr: "Ara kat kütüphanesinin yüksek tavanlı okuma salonunda Haliç'e bakan masaları gör.",
      en: "Step into the serene reading room overlooking the Golden Horn and browse the vault museum.",
    },
  },
  {
    id: "ist-kilicalipasa",
    name: { tr: "Kılıç Ali Paşa Külliyesi", en: "Kılıç Ali Paşa Complex" },
    category: "must_see",
    address: "Kemankeş Karamustafapaşa, 34425 Beyoğlu, İstanbul",
    city: "İstanbul",
    country: "Turkey",
    latitude: 41.0265,
    longitude: 28.9808,
    notabilityScore: 53,
    editorialNote: {
      tr: "Mimar Sinan'ın Tophane kıyısında Ayasofya planından ilhamla kurguladığı zarif 16. yüzyıl cami ve hamam kompleksi.",
      en: "A luminous 16th-century Mimar Sinan complex in Tophane echoing Hagia Sophia's proportions on an intimate scale.",
    },
    tip: {
      tr: "İç mekandaki İznik çinileri ve kubbe pencerelerinden süzülen ışığı öğleden önce izle.",
      en: "Visit mid-morning for clean light streaming across the Iznik tiles and stone courtyard.",
    },
  },
  {
    id: "ist-pandeli",
    name: "Pandeli",
    category: "eat",
    address: "Mısır Çarşısı No:1, 34116 Fatih, İstanbul",
    city: "İstanbul",
    country: "Turkey",
    latitude: 41.0165,
    longitude: 28.9707,
    notabilityScore: 56,
    editorialNote: {
      tr: "Mısır Çarşısı'nın üst katında turkuaz çinilerle kaplı duvarlar arasında 1901'den beri yaşayan klasik İstanbul lokantası.",
      en: "A storied 1901 turquoise-tiled dining room hidden directly above the Spice Bazaar entrance.",
    },
    tip: {
      tr: "Kağıtta levrek, hünkarbeğendi ve bademli kurabiyeyi öğle servisinde dene.",
      en: "Book lunch for the parchment-baked sea bass and slow-braised lamb over smoked eggplant.",
    },
  },
  {
    id: "ist-ciya",
    name: "Çiya Sofrası",
    category: "eat",
    address: "Güneşlibahçe Sk. No:43, 34710 Kadıköy, İstanbul",
    city: "İstanbul",
    country: "Turkey",
    latitude: 40.9891,
    longitude: 29.0263,
    notabilityScore: 55,
    editorialNote: {
      tr: "Anadolu'nun unutulmaya yüz tutmuş yöresel tencere yemeklerini ve mevsimlik reçetelerini araştırıp sunan Kadıköy klasiği.",
      en: "Kadıköy's culinary archive reviving forgotten regional Anatolian stews, stuffed vegetables, and wild-herb dishes.",
    },
    tip: {
      tr: "Günün değişen sıcak tencere tezgahından küçük porsiyonlarla tadım yap.",
      en: "Build a table of half-portions from the daily changing cauldron counter.",
    },
  },
  {
    id: "ist-kronotrop",
    name: "Kronotrop Cihangir",
    category: "drink",
    address: "Firuzağa, Kuloğlu Sk. No:1, 34425 Beyoğlu, İstanbul",
    city: "İstanbul",
    country: "Turkey",
    latitude: 41.0314,
    longitude: 28.9818,
    notabilityScore: 52,
    editorialNote: {
      tr: "İstanbul'da nitelikli kahve kültürünü başlatan öncü kavurucunun Cihangir yokuşundaki sade ve özenli kahve barı.",
      en: "One of Istanbul's founding specialty coffee roasters serving dialed-in filter brews on a leafy Cihangir corner.",
    },
    tip: {
      tr: "Cold drip veya yıkanmış Kenya filtre demlemesini dışarıdaki dar tezgahlarda yudumla.",
      en: "Ask for the washed East African pour-over or cold drip.",
    },
  },
  {
    id: "ist-nack-moda",
    name: { tr: "Moda Sahil ve İskele", en: "Moda Waterfront & Pier" },
    category: "viewpoint",
    address: "Caferağa, Moda Cd., 34710 Kadıköy, İstanbul",
    city: "İstanbul",
    country: "Turkey",
    latitude: 40.9791,
    longitude: 29.0252,
    notabilityScore: 54,
    editorialNote: {
      tr: "Tarihi Yarımada silüetini ve Marmara'daki Adalar hattını karşı kıyıdan sakin bir yürüyüşle izleme noktası.",
      en: "A breezy Asian-side promenade framing the Historic Peninsula skyline and Princes' Islands across the Marmara.",
    },
    tip: {
      tr: "Gün batımında restore edilmiş tarihi Moda İskelesi'nin üst katından silüeti izle.",
      en: "Walk out onto the restored Moda Pier at sunset for an unobstructed skyline view.",
    },
  },
  {
    id: "ist-istanbul-modern",
    name: { tr: "İstanbul Modern", en: "Istanbul Modern" },
    category: "museum",
    address: "Kılıçali Paşa, Tophane İskele Cd. No:1, 34433 Beyoğlu",
    city: "İstanbul",
    country: "Turkey",
    latitude: 41.0261,
    longitude: 28.9831,
    notabilityScore: 57,
    editorialNote: {
      tr: "Renzo Piano imzalı Boğaz kıyısı müze binası; Türkiye'nin modern ve çağdaş sanat koleksiyonunu su yansımalarıyla buluşturur.",
      en: "Renzo Piano's luminous Bosphorus waterfront museum presenting modern and contemporary art from Turkey and beyond.",
    },
    tip: {
      tr: "Üst kattaki sığ yansıma havuzlu seyir terasına mutlaka çık.",
      en: "Finish on the rooftop viewing terrace where a shallow reflecting pool mirrors the Bosphorus.",
    },
  },
  {
    id: "ist-cukurcuma",
    name: { tr: "Çukurcuma Antika Sokakları", en: "Çukurcuma Antique Streets" },
    category: "shopping",
    address: "Çukurcuma Cd., 34425 Beyoğlu, İstanbul",
    city: "İstanbul",
    country: "Turkey",
    latitude: 41.0318,
    longitude: 28.9806,
    notabilityScore: 52,
    editorialNote: {
      tr: "19. yüzyıl apartmanlarının zemin katlarına sıralanmış antikacılar, dönem mobilyaları ve bağımsız tasarım dükkanları.",
      en: "Steep cobblestone lanes lined with antique dealers, mid-century furniture ateliers, and vintage print shops.",
    },
    tip: {
      tr: "Faik Paşa Yokuşu'ndan inip Masumiyet Müzesi çevresindeki yan sokaklara sap.",
      en: "Follow Faik Paşa Street downward and dip into the small side-street workshops.",
    },
  },
  {
    id: "ist-karakoy-gulluoglu",
    name: "Karaköy Güllüoğlu",
    category: "eat",
    address: "Rıhtım Cd. Katlı Otopark Altı No:3, 34425 Beyoğlu",
    city: "İstanbul",
    country: "Turkey",
    latitude: 41.0241,
    longitude: 28.9772,
    notabilityScore: 57,
    editorialNote: {
      tr: "Tek şube geleneğini koruyan, incecik açılmış hamuruyla İstanbul'un referans baklava atölyesi.",
      en: "A single-location heritage pastry house setting the benchmark for crisp, pistachio-filled baklava since 1949.",
    },
    tip: {
      tr: "Fıstıklı özel kare baklava ve ince belli bardakta taze demlenmiş çay söyle.",
      en: "Order a plate of pistachio baklava with a tulip glass of freshly brewed Turkish tea.",
    },
  },
  {
    id: "ist-suleymaniye-terrace",
    name: { tr: "Süleymaniye Camii ve Avlusu", en: "Süleymaniye Mosque & Terrace" },
    category: "viewpoint",
    address: "Prof. Sıddık Sami Onar Cd. No:1, 34116 Fatih, İstanbul",
    city: "İstanbul",
    country: "Turkey",
    latitude: 41.0161,
    longitude: 28.9641,
    notabilityScore: 59,
    editorialNote: {
      tr: "Mimar Sinan'ın üçüncü tepedeki başyapıtı; Haliç'e, Galata Kulesi'ne ve Boğaz girişine bakan şehrin en vakur panoraması.",
      en: "Mimar Sinan's grand mosque atop Istanbul's Third Hill looking straight across the Golden Horn to Galata and the Bosphorus.",
    },
    tip: {
      tr: "Caminin kuzey bahçe duvarından gün batımından hemen önce şehrin sesini dinle.",
      en: "Sit along the northern garden wall just before dusk as ferries crisscross the water below.",
    },
  },
  {
    id: "ist-serdar-i-ekrem",
    name: { tr: "Serdar-ı Ekrem Sokağı", en: "Serdar-ı Ekrem Street" },
    category: "shopping",
    address: "Şahkulu, Serdar-ı Ekrem Cd., 34421 Beyoğlu, İstanbul",
    city: "İstanbul",
    country: "Turkey",
    latitude: 41.0268,
    longitude: 28.9746,
    notabilityScore: 52,
    editorialNote: {
      tr: "Doğan Apartmanı gölgesinde yerel moda tasarımcıları, seramik stüdyoları ve sanat kitapçılarının buluştuğu seçkin Galata aksı.",
      en: "A handsome Galata street beneath the historic Doğan Apartments filled with local designers, ceramics, and art books.",
    },
    tip: {
      tr: "Galata Kulesi kalabalığından bir sokak batıya kayarak bu aksı baştan sona yürü.",
      en: "Step one block west of Galata Tower to stroll this quieter design corridor end to end.",
    },
  },
  {
    id: "ist-fazil-bey",
    name: { tr: "Fazıl Bey'in Türk Kahvesi", en: "Fazıl Bey's Turkish Coffee" },
    category: "drink",
    address: "Serasker Cd. No:1/A, 34710 Kadıköy, İstanbul",
    city: "İstanbul",
    country: "Turkey",
    latitude: 40.9901,
    longitude: 29.0269,
    notabilityScore: 54,
    editorialNote: {
      tr: "Kadıköy Çarşısı içinde 1923'ten beri kendi çekirdeğini kavurup bakır cezvede pişiren köklü kahve evi.",
      en: "A 1923 Kadıköy Market coffeehouse roasting its own beans and brewing velvety Turkish coffee in copper cezves.",
    },
    tip: {
      tr: "Az şekerli veya sade Türk kahvesini badem ezmesi eşliğinde iç.",
      en: "Take a classic unsweetened or lightly sweetened cup on the tiny upper balcony.",
    },
  },
];

function materializePlaces(
  seeds: LocalizedPlaceSeed[],
  locale: Locale,
  routeCoords?: [number, number][]
): VerifiedPlace[] {
  const list = seeds.map((seed) => {
    let detourKm: number | undefined;
    let routeOrder: number | undefined;
    if (routeCoords && routeCoords.length > 1) {
      const metrics = pointToRouteMetrics(seed.latitude, seed.longitude, routeCoords);
      detourKm = metrics.distanceKm;
      routeOrder = metrics.progress;
    }
    const localizedName =
      typeof seed.name === "string" ? seed.name : seed.name[locale];
    return {
      id: seed.id,
      name: localizedName,
      category: seed.category,
      editorialNote: seed.editorialNote[locale],
      tip: seed.tip[locale],
      address: seed.address,
      city: seed.city,
      country: seed.country,
      latitude: seed.latitude,
      longitude: seed.longitude,
      detourKm,
      routeOrder,
      notabilityScore: seed.notabilityScore ?? 52,
      verifiedBy: "curated" as const,
    };
  });

  if (routeCoords) {
    list.sort((a, b) => (a.routeOrder ?? 0) - (b.routeOrder ?? 0));
  }
  return list;
}

export function getCuratedAmsterdam(locale: Locale): TravelPlanResponse {
  const places = materializePlaces(AMSTERDAM_SEEDS, locale);
  return {
    query: "Amsterdam",
    locale,
    mode: "destination",
    title: "Amsterdam",
    subtitle:
      locale === "tr"
        ? "Kanallar, bağımsız müzeler ve mahalle fırınları boyunca seçilmiş şehir rehberi."
        : "An editorial city guide across canal houses, quiet museums, and neighborhood bakeries.",
    center: { latitude: 52.3676, longitude: 4.9041 },
    bbox: computeBbox(places),
    places,
    source: "curated_fallback",
    generatedAt: new Date().toISOString(),
  };
}

export function getCuratedIstanbul(locale: Locale): TravelPlanResponse {
  const places = materializePlaces(ISTANBUL_SEEDS, locale);
  return {
    query: locale === "tr" ? "İstanbul" : "Istanbul",
    locale,
    mode: "destination",
    title: locale === "tr" ? "İstanbul" : "Istanbul",
    subtitle:
      locale === "tr"
        ? "Boğaz'ın iki yakasında mimari, gastronomi ve tasarım sokakları."
        : "Architecture, heritage kitchens, and design streets spanning both shores of the Bosphorus.",
    center: { latitude: 41.0155, longitude: 28.9765 },
    bbox: computeBbox(places),
    places,
    source: "curated_fallback",
    generatedAt: new Date().toISOString(),
  };
}

export function getCuratedEdirneToOslo(
  locale: Locale,
  liveRoute?: RouteSummary | null
): TravelPlanResponse {
  const defaultWaypoints = [
    { name: "Sofia", country: "Bulgaria", latitude: 42.6977, longitude: 23.3219, distanceFromStartKm: 315 },
    { name: "Belgrade", country: "Serbia", latitude: 44.7866, longitude: 20.4489, distanceFromStartKm: 705 },
    { name: "Budapest", country: "Hungary", latitude: 47.4979, longitude: 19.0402, distanceFromStartKm: 1085 },
    { name: "Vienna", country: "Austria", latitude: 48.2082, longitude: 16.3738, distanceFromStartKm: 1330 },
    { name: "Prague", country: "Czechia", latitude: 50.0755, longitude: 14.4378, distanceFromStartKm: 1660 },
    { name: "Berlin", country: "Germany", latitude: 52.52, longitude: 13.405, distanceFromStartKm: 2010 },
    { name: "Copenhagen", country: "Denmark", latitude: 55.6761, longitude: 12.5683, distanceFromStartKm: 2450 },
  ];

  const route: RouteSummary = liveRoute ?? {
    origin: { name: "Edirne", latitude: 41.6771, longitude: 26.5557 },
    destination: { name: "Oslo", latitude: 59.9139, longitude: 10.7522 },
    distanceKm: 2885,
    durationMinutes: 1840,
    geometry: {
      type: "LineString",
      coordinates: EDIRNE_OSLO_FALLBACK_COORDS,
    },
    waypoints: defaultWaypoints,
    alternatives: [
      {
        id: "route-0",
        labelKey: "primary",
        travelMode: "drive",
        viaHint: "Vienna",
        speedBasis:
          locale === "tr"
            ? "Araba · ort. 94 km/sa"
            : "Driving · avg 94 km/h",
        distanceKm: 2885,
        durationMinutes: 1840,
        geometry: {
          type: "LineString",
          coordinates: EDIRNE_OSLO_FALLBACK_COORDS,
        },
        segments: [
          {
            id: "eo-fallback-drive",
            mode: "drive",
            fromLabel: "Edirne",
            toLabel: "Oslo",
            distanceKm: 2885,
            durationMinutes: 1840,
            speedKmh: 94,
            geometry: {
              type: "LineString",
              coordinates: EDIRNE_OSLO_FALLBACK_COORDS,
            },
          },
        ],
        waypoints: defaultWaypoints,
      },
    ],
    activeRouteIndex: 0,
  };

  if (liveRoute && liveRoute.waypoints.length < 3 && liveRoute.activeRouteIndex === 0) {
    route.waypoints = defaultWaypoints;
  }

  const places = materializePlaces(
    EDIRNE_OSLO_SEEDS,
    locale,
    route.geometry.coordinates
  );

  return {
    query: "Edirne to Oslo by car",
    locale,
    mode: "route",
    title: "Edirne → Oslo",
    subtitle:
      locale === "tr"
        ? "Trakya'dan Balkanlar, Orta Avrupa ve İskandinavya üzerinden kuzeye uzanan kara yolu rotası."
        : "An overland drive north from Thrace through the Balkans, Central Europe, and Scandinavia.",
    center: { latitude: 50.8, longitude: 16.5 },
    bbox: computeBbox(places, route.geometry.coordinates),
    route,
    places,
    source: "curated_fallback",
    generatedAt: new Date().toISOString(),
  };
}

export function matchCuratedPreset(
  rawQuery: string
): "amsterdam" | "edirne_oslo" | "istanbul" | null {
  const normalized = rawQuery
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ı/g, "i")
    .trim();

  if (normalized === "amsterdam" || normalized === "amsterdam, netherlands") {
    return "amsterdam";
  }
  if (normalized === "istanbul" || normalized === "istanbul, turkey") {
    return "istanbul";
  }
  if (normalized.includes("edirne") && normalized.includes("oslo")) {
    return "edirne_oslo";
  }
  return null;
}
