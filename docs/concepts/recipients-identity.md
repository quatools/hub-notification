# Destinataires & identités

C'est la couche qui donne au **membre** une existence propre dans le hub,
indépendante de l'app qui a déclenché l'événement. Elle répond à trois besoins
que `auth.users` seul ne couvre pas :

1. notifier quelqu'un **avant** qu'il ait un compte sur le hub ;
2. reconnaître que **la même personne** existe dans **plusieurs apps** ;
3. permettre au membre de **posséder** ses préférences (refuser, rediriger).

## Deux objets

### La fiche destinataire (`recipient`)

Une **personne canonique**. Elle peut exister sans compte (fiche *flottante*)
puis être *réclamée* quand la personne se connecte au hub.

| Champ | Rôle |
|---|---|
| `id` | Identifiant canonique de la personne. |
| `auth_user_id` | Lien vers le compte hub (`auth.users`), ou `null` si flottante. |
| `is_claimed` | `true` une fois la fiche rattachée à un compte. |
| `display_name`, `locale` | Affichage. |

### Le graphe d'identité (`recipient_identity`)

Les **coordonnées** rattachées à une personne. Chaque identité a un `kind` :

| `kind` | Exemple de valeur | Clé de fusion ? |
|---|---|---|
| `app` | `baas-esport` + `membre-123` | ✅ oui (`is_key = true`) |
| `discord` | `123456789012345678` | ❌ non — indice propre à l'app qui le fournit |
| `email` | `jean@example.com` | ❌ non — **indice** |
| `phone` | `+33…` | ❌ non — indice |

::: tip L'email est un indice, jamais une clé
Plusieurs personnes peuvent partager une adresse (famille, alias générique). Le
hub **n'utilise jamais l'email pour fusionner** deux fiches. Une app fait foi
pour **ses** identifiants (`app:external_id`), pas pour un compte Discord ou une
adresse : ces coordonnées servent à livrer ses messages, pas à reconnaître une
personne connue d'une autre app. Un désabonnement, lui, est toujours respecté.
:::

## Comment une fiche naît : la résolution

À chaque `emit`, le hub résout chaque descripteur du tableau `recipients` :

```json
{ "app_user_id": "membre-123", "email": "jean@x.fr", "discord_id": "1234…", "name": "Jean" }
```

- s'il existe déjà une personne avec l'identité clé `baas-esport:membre-123`,
  elle est **réutilisée** ;
- sans `app_user_id`, le `discord_id` sert de clé, **dans cette app seulement** ;
- avec un `email` seul, l'adresse sert de clé, **dans cette app seulement** ;
- sinon, une **fiche flottante** est créée et les identités y sont attachées.

Fournissez toujours un `app_user_id` stable : c'est lui qui relie vos envois aux
réglages du membre.

Aucun envoi n'a lieu pendant la résolution : on ne fait qu'identifier/rattacher.

## Le rattachement de compte (account linking)

Quand le membre se connecte au hub depuis votre app, ce que sa fiche flottante
tient de **votre app** rejoint son compte hub :

```text
1. Dans votre app, le membre clique « Gérer mes notifications ».
2. L'app le redirige vers  /api/link?token=…  (jeton signé HMAC, courte durée).
3. Le hub vérifie le jeton, exige une session (login si besoin).
4. Le membre confirme (écran affiché au premier rattachement seulement).
5. claimAppIdentity() : la personne est ancrée à auth.users ; l'identité,
   l'historique et les refus de votre app la rejoignent.
6. Redirection vers /preferences — le membre voit et gère ses notifications.
```

Une fiche connue de plusieurs apps se rattache app par app : le membre passe une
fois par le lien de chacune. Une identité déjà reliée à un autre compte hub n'est
jamais reprise.

Voir [Souveraineté du membre](/guides/member-sovereignty) pour l'expérience
côté membre, et [Rattachement (/link)](/api/link) pour le contrat technique du
jeton.

## Pourquoi ce modèle (héritage DataWallet)

Ce graphe d'identité « personnes canoniques + identités, email-indice » est
inspiré du modèle DataWallet de Quatools. Son intérêt :

- **multi-app** : Storm, BAAS, Facturation… pointent vers la même personne ;
- **sans friction** : un membre reçoit ses notifications dès le premier
  événement, même sans compte ;
- **souverain** : une fois rattaché, le membre maîtrise ses préférences sur
  toutes les apps à la fois.
