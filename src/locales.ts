// src/locales.ts
// Structured multi-language selector & phrase map for Google Meet UI detection.

export interface MeetLocaleStrings {
  leaveCallLabels: string[];
  captionRegionLabels: string[];
  permanentExitPhrases: string[];
  leftMeetingPhrases: string[];
  returnHomePhrases: string[];
}

export const MEET_LOCALE_MAP: Record<string, MeetLocaleStrings> = {
  en: {
    leaveCallLabels: ['leave call'],
    captionRegionLabels: ['caption', 'transcription'],
    permanentExitPhrases: [
      'You have been removed from the meeting',
      'You’ve been removed from the meeting',
      'The meeting has ended for everyone',
      'Your host ended the meeting',
      'No one responded to your request to join',
      'Your request to join was denied',
    ],
    leftMeetingPhrases: ['You left the meeting'],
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
    leaveCallLabels: [],
    captionRegionLabels: [],
    permanentExitPhrases: [],
    leftMeetingPhrases: ['Je hebt de vergadering verlaten'],
    returnHomePhrases: ['terug naar startscherm'],
  },
  zh_ja: {
    leaveCallLabels: [],
    captionRegionLabels: ['字幕'],
    permanentExitPhrases: [],
    leftMeetingPhrases: [],
    returnHomePhrases: [],
  },
};

const allLocales = Object.values(MEET_LOCALE_MAP);

export const ALL_LEAVE_CALL_LABELS = allLocales.flatMap((l) => l.leaveCallLabels);
export const ALL_CAPTION_REGION_LABELS = allLocales.flatMap((l) => l.captionRegionLabels);
export const ALL_PERMANENT_EXIT_PHRASES = allLocales.flatMap((l) => l.permanentExitPhrases);
export const ALL_LEFT_MEETING_PHRASES = allLocales.flatMap((l) => l.leftMeetingPhrases);
export const ALL_RETURN_HOME_PHRASES = allLocales.flatMap((l) => l.returnHomePhrases);
