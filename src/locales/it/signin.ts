import type { signin as en } from "../en/signin";

export const signin: typeof en = {
	heroTitle: "Un vero player per la tua musica.",
	heroBody:
		"Le tue playlist, i tuoi album e la tua raccolta in un player desktop nativo. Niente schede del browser, niente pubblicità.",
	continueWith: (name, detail) => (detail ? `Continua con ${name}, ${detail}` : `Continua con ${name}`),
	extensionTitle: "Collega Chrome, Edge, Brave o Vivaldi",
	notSignedInTo: "Accesso non effettuato su",
	extensionWindows:
		"Windows protegge i cookie di questi browser in modo che solo il browser possa leggerli. Nixie Link chiede invece la tua sessione YouTube al browser. ",
	extensionFallback: "Se Nixie non trova il profilo di questo browser, usa Nixie Link. ",
	installBefore: "L'estensione non è negli store dei browser. Segui la ",
	installGuide: "guida all'installazione manuale",
	installAfter: ", poi apri Nixie Link una volta. Il tuo profilo comparirà qui automaticamente.",
	connectedThroughExtension: "Collegato tramite l'estensione",
	pairingCode: "Codice di associazione",
	pairingHint: "Copia questo codice dal popup di Nixie Link.",
	connect: "Collega",
	onlyInApp: "L'accesso è disponibile solo nell'app desktop di Nixie.",
	didNotSignIn: "L'accesso non è riuscito. Riprova.",
	title: "Continua con un browser in cui hai già effettuato l'accesso",
	intro:
		"Nixie riprende la sessione YouTube in cui hai già effettuato l'accesso nel tuo browser. Google non consente di accedere dalla finestra di un'app, quindi qui non te lo chiede mai.",
	accountsNote:
		"Ogni riga indica l'account con cui è stato effettuato l'accesso in quel profilo del browser. Il sistema potrebbe chiederti una volta il permesso di leggere i cookie salvati dal browser. Nixie rilegge quel profilo mentre è in esecuzione, perché Google fa scadere la sessione ogni pochi minuti. I cookie vengono inviati a YouTube e a nessun altro.",
	noFirefoxBefore: "Nessun Firefox con accesso effettuato. Accedi a",
	noFirefoxAfter: "in Firefox, oppure collega Chrome, Edge, Brave o Vivaldi tramite l'estensione qui sopra.",
	noBrowserBefore: "Nessun browser con accesso effettuato. Accedi a",
	noBrowserAfter: "in Chrome, Brave, Edge, Vivaldi o Firefox, poi controlla di nuovo.",
	checkAgain: "Controlla di nuovo",
	allowBrowser: (browser) => `Consenti l'accesso a ${browser}`,
	allowBrowserDetail: "macOS nasconde i suoi account a Nixie",
	allowBrowserNote:
		"macOS nasconde i dati di un browser alle altre app finché non lo consenti. Nixie apre per te la cartella di quel browser: premi Consenti senza cambiare cartella. Da quel momento Nixie può leggere quel browser e nessun altro, e vi cerca solo la tua sessione YouTube.",
	allowedNotSignedIn: (browser) =>
		`Ora Nixie può leggere ${browser}, ma non vi ha trovato una sessione YouTube. Accedi lì a music.youtube.com, poi controlla di nuovo.`,
	chooseTitle: "Scegli un account",
	chooseIntro:
		"Ogni account Google e ogni suo canale ha una propria raccolta e un proprio abbonamento Music Premium. Scegli quello che Nixie deve usare. Per cambiarlo in seguito, scegli Cambia account nel menu dell'account.",
	back: "Indietro",
	disclaimer:
		"Nixie è un client indipendente e non ufficiale, e non è affiliato, approvato o sponsorizzato da Google o YouTube. YouTube e YouTube Music sono marchi di Google LLC. Nixie riproduce solo ciò che l'account che colleghi può già riprodurre, e l'uso di quell'account resta soggetto ai termini di YouTube. Nixie comunica con YouTube tramite l'interfaccia privata usata dalle app di YouTube Music, che YouTube non pubblica né supporta, quindi qualsiasi conseguenza ricade sull'account che colleghi.",
	premium: {
		title: "Nixie richiede Music Premium",
		why: "Nixie riproduce senza pubblicità, in background e con un proprio motore audio. YouTube vende queste funzioni con l'abbonamento Music Premium, quindi Nixie riproduce solo per un account che ce l'ha. L'account che hai collegato non ce l'ha.",
		next: "Un abbonamento attivato sul web viene rilevato alla prossima apertura di Nixie. Se esci da qui, torni alla scelta dell'account.",
		signOut: "Esci",
		openYouTubeMusic: "Apri YouTube Music",
	},
	dataAccess: {
		title: (browser) => `Consenti a Nixie di leggere ${browser}`,
		why: (browser) =>
			`Nixie resta collegato leggendo la sessione YouTube salvata in ${browser}, e la rilegge ogni pochi minuti perché Google continua a sostituirla. macOS sta bloccando questa lettura, quindi non si può riprodurre nulla finché non la consenti.`,
		how: (browser) =>
			`Nixie apre per te la cartella di ${browser}: premi Consenti senza cambiare cartella. Da quel momento Nixie può leggere quella cartella, non il resto del disco.`,
		stillBlocked: (browser) => `macOS blocca ancora ${browser}. Riprova senza cambiare cartella, oppure attivalo tu:`,
		stepOpen: "Apri Impostazioni di Sistema, poi Privacy e sicurezza, poi File e cartelle.",
		stepTurnOn: (browser) => `Sotto Nixie, attiva ${browser}.`,
		stepRestart: "Riavvia Nixie.",
		openSettings: "Apri Impostazioni di Sistema",
		restart: "Riavvia Nixie",
		linkBefore: "Se preferisci non consentirlo, ",
		useLink: "collegati tramite Nixie Link",
		linkAfter: ", che legge invece la sessione attraverso il browser.",
	},
	somethingWentWrong: "Si è verificato un problema",
};
