// src/locales.ts
// Structured multi-language selector & phrase map for Google Meet UI detection.

interface MeetLocaleStrings {
  leaveCallLabels: string[];
  captionRegionLabels: string[];
  permanentExitPhrases: string[];
  leftMeetingPhrases: string[];
  returnHomePhrases: string[];
}

const MEET_LOCALE_MAP: Record<string, MeetLocaleStrings> = {
  en: {
    leaveCallLabels: ['leave call'],
    captionRegionLabels: ['caption', 'transcription'],
    permanentExitPhrases: [
      'You have been removed from the meeting',
      "You've been removed from the meeting",
      'You’ve been removed from the meeting',
      'The meeting has ended for everyone',
      'The host has ended the meeting',
      'The host ended this meeting',
      'Your host ended the meeting',
      'This meeting has ended',
      'The meeting has ended',
      'No one responded to your request to join',
      'Your request to join was denied',
    ],
    leftMeetingPhrases: [
      'You left the meeting',
      "You've left the meeting",
      'You’ve left the meeting',
      'You have left the meeting',
      'You left the call',
    ],
    returnHomePhrases: ['return to home screen'],
  },
  es: {
    leaveCallLabels: ['salir de la llamada'],
    captionRegionLabels: ['subtítulo'],
    permanentExitPhrases: [
      'Se ha terminado la reunión para todos',
      'El organizador ha finalizado la reunión',
      'Te han quitado de la reunión',
      'Se te ha expulsado de la reunión',
      'Nadie ha respondido a tu solicitud para unirte',
    ],
    leftMeetingPhrases: ['Has salido de la reunión'],
    returnHomePhrases: ['volver a la pantalla de inicio'],
  },
  fr: {
    leaveCallLabels: ["quitter l'appel", 'quitter la réunion'],
    captionRegionLabels: ['sous-titre'],
    permanentExitPhrases: [
      'La réunion est terminée pour tout le monde',
      "L'organisateur a mis fin à la réunion",
      'Vous avez été exclu de la réunion',
      "Personne n'a répondu à votre demande de participation",
    ],
    leftMeetingPhrases: ['Vous avez quitté la réunion'],
    returnHomePhrases: ["revenir à l'écran d'accueil"],
  },
  de: {
    leaveCallLabels: ['anruf verlassen'],
    captionRegionLabels: ['untertitel'],
    permanentExitPhrases: [
      'Die Besprechung wurde für alle beendet',
      'Der Organisator hat die Besprechung beendet',
      'Sie wurden aus der Besprechung entfernt',
      'Niemand hat auf Ihre Teilnahmebitte geantwortet',
    ],
    leftMeetingPhrases: ['Sie haben die Besprechung verlassen'],
    returnHomePhrases: ['zurück zum startbildschirm'],
  },
  pt: {
    leaveCallLabels: ['sair da chamada'],
    captionRegionLabels: ['legenda'],
    permanentExitPhrases: [
      'A reunião terminou para todos',
      'O organizador encerrou a reunião',
      'Você foi removido da reunião',
      'Ninguém respondeu ao seu pedido de participação',
    ],
    leftMeetingPhrases: ['Você saiu da reunião'],
    returnHomePhrases: ['voltar à tela inicial'],
  },
  it: {
    leaveCallLabels: ['abbandona la chiamata'],
    captionRegionLabels: ['sottotitoli'],
    permanentExitPhrases: [
      'La riunione è terminata per tutti',
      "L'organizzatore ha terminato la riunione",
      'Sei stato rimosso dalla riunione',
    ],
    leftMeetingPhrases: ['Hai abbandonato la riunione', 'Sei uscito dalla riunione'],
    returnHomePhrases: ['torna alla schermata iniziale'],
  },
  nl: {
    leaveCallLabels: ['gesprek verlaten'],
    captionRegionLabels: ['ondertiteling', 'bijschriften'],
    permanentExitPhrases: [
      'De vergadering is voor iedereen beëindigd',
      'De organisator heeft de vergadering beëindigd',
      'Je bent uit de vergadering verwijderd',
      'Niemand heeft gereageerd op je verzoek om deel te nemen',
    ],
    leftMeetingPhrases: ['Je hebt de vergadering verlaten'],
    returnHomePhrases: ['terug naar startscherm'],
  },
  zh_ja: {
    leaveCallLabels: ['退出通话', '离开通话', '通話から退出'],
    captionRegionLabels: ['字幕'],
    permanentExitPhrases: [
      '会议已对所有人结束',
      '主持人已结束会议',
      '您已被移出会议',
      '全員に対して会議が終了しました',
      '主催者が会議を終了しました',
      '会議から削除されました',
    ],
    leftMeetingPhrases: ['您已离开会议', '会議から退出しました'],
    returnHomePhrases: ['返回主屏幕', 'ホーム画面に戻る'],
  },
};

const allLocales = Object.values(MEET_LOCALE_MAP);

export const ALL_LEAVE_CALL_LABELS = allLocales.flatMap((l) => l.leaveCallLabels);
export const ALL_CAPTION_REGION_LABELS = allLocales.flatMap((l) => l.captionRegionLabels);
export const ALL_PERMANENT_EXIT_PHRASES = allLocales.flatMap((l) => l.permanentExitPhrases);
export const ALL_LEFT_MEETING_PHRASES = allLocales.flatMap((l) => l.leftMeetingPhrases);
export const ALL_RETURN_HOME_PHRASES = allLocales.flatMap((l) => l.returnHomePhrases);

// Pre-lowercased once at module load to avoid repeated allocations during polling/mutation checks
export const ALL_PERMANENT_EXIT_PHRASES_LOWER = ALL_PERMANENT_EXIT_PHRASES.map((p) => p.toLowerCase());
export const ALL_LEFT_MEETING_PHRASES_LOWER = ALL_LEFT_MEETING_PHRASES.map((p) => p.toLowerCase());
export const ALL_RETURN_HOME_PHRASES_LOWER = ALL_RETURN_HOME_PHRASES.map((p) => p.toLowerCase());
