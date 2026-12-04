/// Short BellBot lines for listening tests, in the four languages the concierge targets.
enum VoicePresets {
    static func phrases(for language: VoiceLanguage) -> [String] {
        switch language {
        case .en:
            return [
                "Hi! I'm BellBot. I can help you get back into your room.",
                "Welcome to the hotel. Your room is ready on the third floor.",
                "Before I issue a new key, I need to quickly check who you are.",
                "Basel SBB station is about fifteen minutes on foot from here.",
            ]
        case .de:
            return [
                "Grüezi! Bevor ich einen neuen Schlüssel ausgebe, muss ich kurz prüfen, wer Sie sind.",
                "Willkommen im Hotel. Ihr Zimmer ist im dritten Stock bereit.",
                "Der Bahnhof Basel SBB ist etwa fünfzehn Minuten zu Fuss entfernt.",
                "Möchten Sie, dass ich Ihnen ein Taxi zum Flughafen bestelle?",
            ]
        case .fr:
            return [
                "Bonjour ! Je suis BellBot. Je peux vous aider à retourner dans votre chambre.",
                "Bienvenue à l'hôtel. Votre chambre est prête au troisième étage.",
                "Avant de vous donner une nouvelle clé, je dois vérifier votre identité.",
                "La gare de Bâle CFF est à environ quinze minutes à pied.",
            ]
        case .it:
            return [
                "Buonasera! Posso aiutarla a rientrare nella sua camera.",
                "Benvenuto in hotel. La sua camera è pronta al terzo piano.",
                "Prima di darle una nuova chiave, devo verificare chi è.",
                "La stazione di Basilea FFS è a circa quindici minuti a piedi.",
            ]
        }
    }
}
