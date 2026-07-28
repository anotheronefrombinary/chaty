import type { Dictionary } from "./types";

/**
 * Georgian — DRAFT, NOT PUBLISHED.
 *
 * `KA_ENABLED` is `false` (see ./index.ts): `/ka/*` 404s, no toggle renders, no
 * hreflang is emitted and nothing here reaches a visitor. The draft exists so
 * the type contract is exercised from day one — the annotation below is what
 * makes a missing key a build error.
 *
 * Before the flag flips, a native Georgian speaker must review every string.
 * Machine-flavoured Georgian would read as AI-generated and undercut exactly
 * the market this locale exists for.
 */
const ka: Dictionary = {
  routes: {
    home: "მთავარი",
  },

  meta: {
    home: {
      title: "chaty — AI მხარდაჭერა, რომელიც თქვენი მაღაზიის მონაცემებით პასუხობს",
      description:
        "chaty მომხმარებლებს პასუხობს თქვენივე კატალოგისა და ცოდნის ბაზის მიხედვით — რეალური ფასები, რეალური მარაგი და გულწრფელი „არ ვიცი“ გამოგონილი პასუხის ნაცვლად.",
    },
  },

  header: {
    skipToContent: "გადასვლა მთავარ შიგთავსზე",
    primaryNav: "მთავარი",
    localeSwitcher: "ენა",
    logIn: "შესვლა",
    startFree: "დაიწყეთ უფასოდ",
  },

  footer: {
    tagline:
      "მომხმარებელთა მხარდაჭერის AI ონლაინ მაღაზიებისთვის. ის პასუხობს თქვენი კატალოგისა და წესების მიხედვით — და ამბობს, როცა პასუხი არ იცის.",
    siteHeading: "საიტი",
    accountHeading: "ანგარიში",
    logIn: "შესვლა",
    startFree: "დაიწყეთ უფასოდ",
    rights: "ყველა უფლება დაცულია.",
    aiDisclosure: "chaty მომხმარებელს ატყობინებს, რომ AI აგენტს ესაუბრება.",
  },

  home: {
    eyebrow: "დაფუძნებული AI მხარდაჭერა ონლაინ მაღაზიებისთვის",
    headline: "მხარდაჭერის AI, რომელიც თქვენი მაღაზიის მონაცემებით პასუხობს — და არაფერს იგონებს.",
    subhead:
      "დააკავშირეთ კატალოგი, დაამატეთ თქვენი წესები, გატესტეთ და ჩასვით ერთი ხაზი კოდი საიტზე. chaty ასახელებს რეალურ ფასებს პირდაპირ კატალოგიდან, იღებს შეკვეთას და გადასცემს თქვენს გუნდს, როგორც კი დარწმუნებული აღარაა.",
    ctaPrimary: "დაიწყეთ უფასოდ",
    ctaSecondary: "შესვლა",
    note: "ბარათი არ სჭირდება. ყოველი პასუხი მოწმდება თქვენს კატალოგთან, სანამ მომხმარებელი მას დაინახავს.",

    demo: {
      storeName: "სადემონსტრაციო მაღაზია",
      scripted: "სცენარული მაგალითი",
      transcriptLabel: "სცენარული საუბარი მომხმარებელსა და chaty-ს შორის",
      speakerCustomer: "მომხმარებელი",
      speakerAgent: "chaty",
      evidenceHeading: "რისი თქმის უფლება ჰქონდა",
      evidenceIntro:
        "ყოველი პასუხი მხოლოდ ქვემოთ მოცემული ჩანაწერებისგან იგება. მაღაზიის შესახებ სხვა არაფერია მოდელის კონტექსტში.",
      toolLabel: "ხელსაწყოს გამოძახება",
      rowsLabel: "დაბრუნებული ჩანაწერები",
      guardLabel: "შემოწმება",
      noRows: "ვერაფერი მოიძებნა",
      cited: "პასუხში ციტირებული:",
      tryLive: "ცოცხლად გამოცდა",
      footnote:
        "რეალური ხელსაწყოები, რეალური შემოწმებები. ბოლო პასუხი ყველაზე მნიშვნელოვანია: ის ამბობს, რომ არ იცის.",
    },
  },

  notFound: {
    code: "404",
    title: "ასეთი გვერდი არ არსებობს",
    body: "ბმული შესაძლოა მოძველებულია ან გვერდი გადატანილია. თუ სისტემაში იყავით შესული, თქვენი კატალოგი და მიმოწერები ხელუხლებელია.",
    ctaHome: "დაბრუნება chaty.ge-ზე",
    ctaDashboard: "პანელზე გადასვლა",
  },
};

export default ka;
