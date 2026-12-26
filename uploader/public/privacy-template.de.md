# Datenschutzerklärung

Diese Seite erklärt, welche Daten beim Besuch von {{site_name}} anfallen und was damit passiert.

## Verantwortlich

{{controller_name}}  
{{controller_address}}  
E-Mail: {{controller_email}}

Bei Fragen zum Datenschutz oder zu deinen Daten kannst du dich jederzeit dort melden.

## Besuch der Website

Beim Aufruf einer Seite überträgt dein Browser technische Daten an den Server: IP-Adresse, Datum und Uhrzeit, aufgerufene Adresse, zuvor besuchte Seite und Angaben zu Browser und Betriebssystem. Ohne diese Daten kann die Seite nicht ausgeliefert werden.

{{#server_logs}}
Diese Angaben stehen auch in Server-Protokollen. Sie dienen dazu, Fehler zu finden und Angriffe abzuwehren, und werden nach {{log_retention_days}} Tagen gelöscht.
{{/server_logs}}

## Hosting

{{#self_hosted}}
Die Website und die Bilder werden selbst betrieben, auf einem eigenen Server in {{hosting_country}}. Es ist kein externer Hosting-Anbieter beteiligt.
{{/self_hosted}}
{{#external_hosting}}
Die Website und die Bilder werden bei {{hosting_provider}} in {{hosting_country}} betrieben. Der Anbieter kann dabei technisch auf die oben genannten Daten zugreifen.
{{/external_hosting}}

## Cookies und Speicher im Browser

Beim Lesen dieser Website werden keine Cookies gesetzt. Wenn du die Darstellung auf hell oder dunkel umstellst, wird diese Auswahl nur in deinem Browser gespeichert. Du kannst sie dort jederzeit löschen.

{{#statistics}}
Wenn du die detaillierte Statistik erlaubst oder ablehnst, speichert dein Browser nur deine Entscheidung und ihr Ablaufdatum für sechs Monate im lokalen Speicher. Du kannst den Eintrag löschen oder deine Wahl unten auf der Seite unter «Statistik-Einstellungen» ändern.

## Besucherstatistik

Der Server zählt täglich die Aufrufe je Seite und Sprache sowie die Gesamtzahl nicht gefundener Seiten ohne deren Adressen. Diese Zähler bleiben dauerhaft gespeichert, ohne einzelne Besuchseinträge oder Besucherkennungen. Sie funktionieren auch ohne JavaScript und wenn du die detaillierte Statistik ablehnst.

Nur wenn du «Erlauben» wählst, werden zusätzlich die aufgerufene Seite, die verweisende Domain, Kampagnenangaben im Link, das ungefähre Land, Gerätetyp, Browser und Betriebssystem erfasst. Um Besucher innerhalb eines Tages zu unterscheiden, bildet der Server aus IP-Adresse, Browserkennung, Website-Adresse und einem täglich wechselnden Zufallswert einen Prüfwert. Die Statistik speichert weder die IP-Adresse im Klartext noch eine Besucherkennung im Browser.

Einzelne Besuchseinträge werden nach {{statistics_retention_days}} Tagen gelöscht. Zusammengefasste Zahlen und fehlerhafte Links ohne Abfrageparameter mit Anzahl und letztem Aufruf bleiben ohne Besucherkennung erhalten. Es gehen keine Daten an externe Analysedienste.

Schliessen oder Ignorieren bedeutet keine Zustimmung. Ein Widerruf beendet die künftige detaillierte Erfassung, nicht die einfache Zählung. Er ändert nichts an der Rechtmässigkeit der bisherigen Verarbeitung. Erhält der Server «Do Not Track» oder «Global Privacy Control», entfallen beide Messungen.
{{/statistics}}

{{#comments}}
## Kommentare

Wenn du einen Kommentar schreibst, werden dein Name, der Text und der Zeitpunkt gespeichert. Du kannst auch einen Spitznamen verwenden. Eine E-Mail-Adresse wird nicht verlangt. Name und Text sind nach der Freigabe öffentlich sichtbar.

Zum Schutz vor Spam wird deine IP-Adresse kurz im Arbeitsspeicher verarbeitet, aber nicht zusammen mit dem Kommentar gespeichert. Als Spam erkannte Kommentare werden nach {{spam_retention_days}} Tagen gelöscht. Andere Kommentare bleiben gespeichert, bis sie gelöscht werden. Wenn dein Kommentar gelöscht werden soll, genügt eine Nachricht.

{{#comments_ai_check}}
### Spam-Prüfung mit KI

Kommentare werden vor der Freigabe automatisch auf Spam geprüft. Kommentare, die nicht schon durch einfache Regeln als Spam erkannt werden, prüft ein KI-Dienst von {{ai_provider}}. Dafür werden der Kommentartext, der Titel des Beitrags und die Sprache übermittelt, ohne das Namensfeld und ohne deine IP-Adresse.

Vertragspartner ist {{ai_contracting_party}}. Die Daten können in folgenden Ländern verarbeitet werden: {{ai_countries}}. Grundlage für die Übermittlung ins Ausland: {{ai_transfer_safeguard}}. Laut Anbieter werden die übermittelten Texte in der Regel spätestens nach {{ai_retention_days}} Tagen gelöscht.

Die KI kann einen Kommentar als Spam aussortieren, aber nie freigeben. Über die Veröffentlichung entscheidet immer ein Mensch. Wenn dein Kommentar zu Unrecht aussortiert wurde, genügt eine Nachricht.
{{/comments_ai_check}}
{{/comments}}

{{#photos_of_people}}
## Personen auf Fotos

Auf den Fotos können Menschen zu sehen sein. Wenn du dich erkennst und das Bild nicht veröffentlicht haben möchtest, melde dich, dann wird es entfernt.
{{/photos_of_people}}

## Links zu anderen Websites

Diese Website enthält Links zu anderen Angeboten. Erst wenn du einen Link anklickst, werden Daten an den jeweiligen Anbieter übertragen. Dort gelten dessen eigene Datenschutzregeln.

## Deine Rechte

Du kannst Auskunft über deine Daten verlangen, sie berichtigen oder löschen lassen und der Bearbeitung widersprechen. Unter den gesetzlichen Voraussetzungen kannst du auch die Herausgabe deiner Daten verlangen. Eine Nachricht an die Adresse oben genügt.

Du kannst dich ausserdem an die zuständige Aufsichtsbehörde wenden: {{supervisory_authority}}.

{{#gdpr}}
Soweit die Datenschutz-Grundverordnung der EU gilt, beruht der sichere und zuverlässige Betrieb der Website auf berechtigten Interessen (Art. 6 Abs. 1 Bst. f DSGVO). Du kannst dich auch bei der Aufsichtsbehörde an deinem Wohnort beschweren.
{{#statistics}}

Die detaillierte Statistik beruht auf deiner Einwilligung (Art. 6 Abs. 1 Bst. a DSGVO). Soweit die einfache Zählung personenbezogene Daten verarbeitet, dient sie dem berechtigten Interesse, die Nutzung der Website zu verstehen (Art. 6 Abs. 1 Bst. f DSGVO).
{{/statistics}}
{{/gdpr}}

## Änderungen

Diese Datenschutzerklärung wird angepasst, wenn sich die Website oder die Rechtslage ändert. Es gilt die hier veröffentlichte Fassung.

Stand: {{last_updated}}
