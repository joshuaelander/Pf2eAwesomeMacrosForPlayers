/**
 * PF2e Treat Wounds & Battle Medicine Macro (Skill Actions)
 *
 * Features:
 * - Unified setup dialog supporting both Treat Wounds and Battle Medicine (auto-selects
 *   Battle Medicine during active combat if the actor has the feat, otherwise Treat Wounds).
 * - Automatically detects healer proficiency and pre-selects the highest eligible DC
 *   (Trained DC 15, Expert DC 20, Master DC 30, Legendary DC 40).
 * - Supports alternate Medicine skills via feats (Chirurgeon -> Crafting, Natural Medicine -> Nature).
 * - Automatically detects and integrates Assurance (Medicine), Risky Surgery, Mortal Healing,
 *   Medic Dedication, Forensic Medicine, Continual Recovery, Ward Medic, Godless Healing, and Robust Health.
 * - Tracks per-healer Battle Medicine immunity and Treat Wounds immunity on targets, showing non-blocking
 *   inline reminders and applying the official immunity effect via socketlib.
 * - Rolls official PF2e skill checks and DamageRoll healing/damage cards with clickable Apply buttons.
 */

import { DEGREE } from "../constants.js";

export const TREAT_WOUNDS_MACRO_NAME = "Treat Wounds & Battle Medicine";
export const TREAT_WOUNDS_MACRO_ICON = "systems/pf2e/icons/features/feats/treat-wounds.webp";

const MODULE_ID = "pf2e-awesome-macros-for-players";
const FALLBACK_HEAL_ICON = "icons/svg/heal.svg";

const ACTION_MODE = Object.freeze({
    BATTLE_MEDICINE: "battle-medicine",
    TREAT_WOUNDS: "treat-wounds"
});

const FEAT_SLUGS = Object.freeze({
    BATTLE_MEDICINE: "battle-medicine",
    MEDIC_DEDICATION: "medic-dedication",
    RISKY_SURGERY: "risky-surgery",
    NATURAL_MEDICINE: "natural-medicine",
    FORENSIC_MEDICINE: "forensic-medicine",
    GODLESS_HEALING: "godless-healing",
    MORTAL_HEALING: "mortal-healing",
    WARD_MEDIC: "ward-medic",
    CONTINUAL_RECOVERY: "continual-recovery",
    ASSURANCE: "assurance",
    CHIRURGEON: "chirurgeon",
    ROBUST_HEALTH: "robust-health"
});

const DC_TIERS = Object.freeze([
    Object.freeze({ dc: 15, minRank: 1, flatBonus: 0, medicBonus: 0, label: "DC 15 (Trained)" }),
    Object.freeze({ dc: 20, minRank: 2, flatBonus: 10, medicBonus: 5, label: "DC 20 (Expert, +10 HP)" }),
    Object.freeze({ dc: 30, minRank: 3, flatBonus: 30, medicBonus: 10, label: "DC 30 (Master, +30 HP)" }),
    Object.freeze({ dc: 40, minRank: 4, flatBonus: 50, medicBonus: 15, label: "DC 40 (Legendary, +50 HP)" })
]);

const IMMUNITY_REF = Object.freeze({
    PACK_ID: "pf2e.feat-effects",
    BATTLE_MEDICINE_NAME: "Effect: Battle Medicine Immunity",
    BATTLE_MEDICINE_SLUG: "effect-battle-medicine-immunity",
    TREAT_WOUNDS_NAME: "Effect: Treat Wounds Immunity",
    TREAT_WOUNDS_SLUG: "effect-treat-wounds-immunity"
});

function escapeHtml(unsafe) {
    if (unsafe === undefined || unsafe === null) return "";
    return String(unsafe)
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#039;");
}

function actorHasFeat(actor, slug, fallbackName = null) {
    if (!actor) return false;
    const targetName = (fallbackName || slug.replaceAll("-", " ")).toLowerCase();
    const checkItem = (item) => {
        const s = (item.slug || item.system?.slug || "").toLowerCase();
        const n = (item.name || "").toLowerCase();
        return s === slug || n === targetName || n.startsWith(`${targetName} (`);
    };
    return Boolean(
        actor.itemTypes?.feat?.some(checkItem) ||
        actor.itemTypes?.action?.some(checkItem)
    );
}

function hasAssuranceForSkill(actor, skillSlug) {
    if (!actor?.itemTypes?.feat) return false;
    return actor.itemTypes.feat.some(f => {
        const s = (f.slug || f.system?.slug || "").toLowerCase();
        const n = (f.name || "").toLowerCase();
        if (s !== FEAT_SLUGS.ASSURANCE && !n.startsWith("assurance")) return false;
        const ruleSelection = f.flags?.pf2e?.rulesSelections?.assurance;
        if (typeof ruleSelection === "string" && ruleSelection.toLowerCase() === skillSlug) return true;
        return n.includes(skillSlug);
    });
}

function getSkillObject(actor, skillKey) {
    return actor?.skills?.[skillKey] ?? actor?.system?.skills?.[skillKey] ?? null;
}

function getSkillRank(actor, skillKey) {
    const skill = getSkillObject(actor, skillKey);
    return Number(skill?.rank ?? skill?.proficient ?? 0);
}

function getSkillModifier(actor, skillKey) {
    const skill = getSkillObject(actor, skillKey);
    return Number(skill?.check?.mod ?? skill?.mod ?? skill?.totalModifier ?? skill?.value ?? 0);
}

function getAssuranceTotal(actor, skillKey) {
    const rank = getSkillRank(actor, skillKey);
    if (rank <= 0) return 10;
    const level = Number(actor?.system?.details?.level?.value ?? actor?.level ?? 1);
    return 10 + level + (rank * 2);
}

function calculateDegreeOfSuccess(total, dc, dieResult = null) {
    const diff = total - dc;
    let degree = 1; // Failure
    if (diff >= 10) degree = 3; // Critical Success
    else if (diff >= 0) degree = 2; // Success
    else if (diff <= -10) degree = 0; // Critical Failure

    if (dieResult === 20) degree = Math.min(3, degree + 1);
    else if (dieResult === 1) degree = Math.max(0, degree - 1);

    const map = [DEGREE.CRITICAL_FAILURE, DEGREE.FAILURE, DEGREE.SUCCESS, DEGREE.CRITICAL_SUCCESS];
    return map[degree];
}

function captureNextSkillRoll(actorId, skillKey, timeoutMs = 120000) {
    return new Promise((resolve) => {
        const matchesMsg = (msg) => {
            if (msg.actor?.id !== actorId) return false;
            const ctx = msg.flags?.pf2e?.context;
            if (!ctx) return false;
            return ctx.type === "skill-check" ||
                ctx.domains?.includes(skillKey) ||
                ctx.domains?.includes("medicine");
        };

        const hookId = Hooks.on("createChatMessage", (msg) => {
            if (matchesMsg(msg)) {
                Hooks.off("createChatMessage", hookId);
                resolve(msg);
            }
        });

        setTimeout(() => {
            Hooks.off("createChatMessage", hookId);
            const recent = game.messages?.contents?.slice(-6).reverse().find(matchesMsg) ?? null;
            resolve(recent);
        }, timeoutMs);
    });
}

function targetHasImmunity(targetActor, healerActor, mode) {
    const effects = targetActor?.itemTypes?.effect ?? [];
    if (mode === ACTION_MODE.BATTLE_MEDICINE) {
        return effects.some(e => {
            const flag = e.flags?.[MODULE_ID];
            if (flag?.isBattleMedicineImmunity) {
                return flag.healerActorId === healerActor.id;
            }
            const originUuid = e.system?.context?.origin?.actor;
            if (originUuid && originUuid !== healerActor.uuid) return false;

            const slug = (e.slug || e.system?.slug || "").toLowerCase();
            const name = (e.name || "").toLowerCase();
            if (slug === IMMUNITY_REF.BATTLE_MEDICINE_SLUG || name.includes("battle medicine")) {
                // If an external effect has a parenthesized healer name, check if it matches
                if (name.includes("(") && !name.includes(healerActor.name.toLowerCase())) {
                    return false;
                }
                return true;
            }
            return false;
        });
    }

    return effects.some(e => {
        if (e.flags?.[MODULE_ID]?.isTreatWoundsImmunity) return true;
        const slug = (e.slug || e.system?.slug || "").toLowerCase();
        const name = (e.name || "").toLowerCase();
        return slug === IMMUNITY_REF.TREAT_WOUNDS_SLUG || name.includes("treat wounds");
    });
}

/**
 * Builds the PF2e immunity effect document for Battle Medicine or Treat Wounds.
 */
async function buildImmunityEffectData(healerActor, targetActor, mode, healerFeats) {
    const isBM = mode === ACTION_MODE.BATTLE_MEDICINE;
    const targetHasGodless = actorHasFeat(targetActor, FEAT_SLUGS.GODLESS_HEALING, "Godless Healing");
    const targetHasRobust = actorHasFeat(targetActor, FEAT_SLUGS.ROBUST_HEALTH, "Robust Health");

    let durationValue = 1;
    let durationUnit = "hours";
    if (isBM) {
        if (healerFeats.forensicMedicine || targetHasGodless || targetHasRobust) {
            durationValue = 1;
            durationUnit = "hours";
        } else {
            durationValue = 1;
            durationUnit = "days";
        }
    } else if (healerFeats.continualRecovery) {
        durationValue = 10;
        durationUnit = "minutes";
    }

    let baseData = null;
    const pack = game.packs.get(IMMUNITY_REF.PACK_ID);
    if (pack) {
        try {
            const index = await pack.getIndex({ fields: ["system.slug"] });
            const targetSlug = isBM ? IMMUNITY_REF.BATTLE_MEDICINE_SLUG : IMMUNITY_REF.TREAT_WOUNDS_SLUG;
            const targetName = isBM ? IMMUNITY_REF.BATTLE_MEDICINE_NAME : IMMUNITY_REF.TREAT_WOUNDS_NAME;
            const entry = index.find(e => e.system?.slug === targetSlug || e.name === targetName);
            if (entry) {
                const doc = await pack.getDocument(entry._id);
                if (doc) baseData = doc.toObject();
            }
        } catch (err) {
            console.warn("PF2e Treat Wounds | Could not load immunity effect from compendium:", err);
        }
    }

    if (!baseData) {
        baseData = {
            type: "effect",
            name: isBM ? `Battle Medicine Immunity (${healerActor.name})` : "Treat Wounds Immunity",
            img: TREAT_WOUNDS_MACRO_ICON || FALLBACK_HEAL_ICON,
            system: {
                slug: isBM ? IMMUNITY_REF.BATTLE_MEDICINE_SLUG : IMMUNITY_REF.TREAT_WOUNDS_SLUG,
                level: { value: 1 },
                tokenIcon: { show: true },
                description: {
                    value: isBM
                        ? `<p>Temporarily immune to <strong>${escapeHtml(healerActor.name)}</strong>'s Battle Medicine.</p>`
                        : `<p>Temporarily immune to Treat Wounds.</p>`
                },
                rules: []
            }
        };
    }

    delete baseData._id;
    baseData.name = isBM ? `Battle Medicine Immunity (${healerActor.name})` : "Treat Wounds Immunity";
    baseData.system = baseData.system || {};
    baseData.system.tokenIcon = { show: true };
    baseData.system.duration = {
        value: durationValue,
        unit: durationUnit,
        expiry: "turn-start",
        sustained: false
    };
    baseData.system.context = {
        origin: {
            actor: healerActor.uuid
        }
    };
    baseData.flags = baseData.flags || {};
    baseData.flags[MODULE_ID] = isBM
        ? {
            isBattleMedicineImmunity: true,
            healerActorId: healerActor.id,
            healerActorUuid: healerActor.uuid,
            healerName: healerActor.name
        }
        : {
            isTreatWoundsImmunity: true,
            healerActorId: healerActor.id
        };

    return baseData;
}

/**
 * Socketlib GM handler to apply Treat Wounds / Battle Medicine immunity effects onto an ally actor.
 */
export async function applyMedicineImmunityAsGM(targetActorUuid, immunityData) {
    if (!targetActorUuid || !immunityData) return false;
    const resolved = await fromUuid(targetActorUuid);
    const targetActor = resolved?.actor ?? resolved;
    if (!targetActor || typeof targetActor.createEmbeddedDocuments !== "function") return false;

    const incomingFlag = immunityData.flags?.[MODULE_ID] || {};
    const existingIds = (targetActor.itemTypes?.effect ?? [])
        .filter(e => {
            const flag = e.flags?.[MODULE_ID];
            if (incomingFlag.isBattleMedicineImmunity) {
                return flag?.isBattleMedicineImmunity && flag.healerActorId === incomingFlag.healerActorId;
            }
            if (incomingFlag.isTreatWoundsImmunity) {
                return Boolean(flag?.isTreatWoundsImmunity);
            }
            return false;
        })
        .map(e => e.id);

    try {
        if (existingIds.length > 0) {
            await targetActor.deleteEmbeddedDocuments("Item", existingIds);
        }
        await targetActor.createEmbeddedDocuments("Item", [immunityData]);
        return true;
    } catch (err) {
        console.error("PF2e Treat Wounds | Failed to apply immunity effect as GM:", err);
        return false;
    }
}

/**
 * Computes the healing formula for a specific target, DC tier, degree of success, and options.
 */
function buildHealingFormula({ degree, tier, mode, doubleDuration, healerLevel, healerFeats, targetActor }) {
    const isCrit = degree === DEGREE.CRITICAL_SUCCESS;
    let diceCount = isCrit ? 4 : 2;
    let flatBonus = tier.flatBonus;

    if (mode === ACTION_MODE.TREAT_WOUNDS && doubleDuration) {
        diceCount *= 2;
        flatBonus *= 2;
    }

    if (healerFeats.medicDedication && tier.medicBonus > 0) {
        flatBonus += tier.medicBonus;
    }
    if (mode === ACTION_MODE.BATTLE_MEDICINE && healerFeats.forensicMedicine) {
        flatBonus += healerLevel;
    }
    if (actorHasFeat(targetActor, FEAT_SLUGS.GODLESS_HEALING, "Godless Healing")) {
        flatBonus += 5;
    }
    if (actorHasFeat(targetActor, FEAT_SLUGS.ROBUST_HEALTH, "Robust Health")) {
        const targetLevel = Number(targetActor?.system?.details?.level?.value ?? targetActor?.level ?? 1);
        flatBonus += targetLevel;
    }

    return flatBonus > 0 ? `${diceCount}d8 + ${flatBonus}` : `${diceCount}d8`;
}

/**
 * Posts a PF2e DamageRoll chat card (healing or damage) linked to the target token if available.
 */
async function postMedicineDamageRoll({ actor, token, targetToken, formula, damageType, flavorHtml }) {
    const targetTokenDoc = targetToken?.document ?? targetToken ?? null;
    const targetData = targetTokenDoc?.uuid ? {
        token: targetTokenDoc.uuid,
        actor: targetToken?.actor?.uuid ?? targetTokenDoc.actorId ?? null
    } : null;

    const flags = targetData ? { pf2e: { target: targetData, context: { target: targetData } } } : {};

    try {
        const DamageRoll = CONFIG.Dice.rolls.find(r => r.name === "DamageRoll");
        if (DamageRoll) {
            const roll = new DamageRoll(`${formula}[${damageType}]`);
            await roll.evaluate();
            await roll.toMessage({
                speaker: ChatMessage.getSpeaker({ actor, token }),
                flavor: flavorHtml,
                flags
            });
            return;
        }
    } catch (err) {
        console.warn("PF2e Treat Wounds | DamageRoll fallback triggered:", err);
    }

    await ChatMessage.create({
        user: game.user.id,
        speaker: ChatMessage.getSpeaker({ actor, token }),
        content: `${flavorHtml}<p>@Damage[(${formula})[${damageType}]]</p>`,
        flags
    });
}

/**
 * Resolves the active healer actor/token and available skills.
 */
function resolveHealer() {
    const controlled = canvas?.tokens?.controlled ?? [];
    let token = null;
    let actor = null;

    if (controlled.length === 1) {
        token = controlled[0];
        actor = token.actor;
    } else if (!game.user.isGM && game.user.character) {
        actor = game.user.character;
        token = actor.getActiveTokens()[0] ?? null;
    } else if (controlled.length > 1) {
        ui.notifications.info("Please select only one healer token.");
        return null;
    } else {
        ui.notifications.info("Please select your character's token first.");
        return null;
    }

    if (!actor) {
        ui.notifications.warn("No valid actor found.");
        return null;
    }

    return { actor, token };
}

/**
 * Executes the Treat Wounds / Battle Medicine roll, healing card, and immunity application.
 */
async function runMedicineAction({
    actor,
    token,
    targets,
    mode,
    skillKey,
    chosenDC,
    useAssurance,
    useRiskySurgery,
    useMortalHealing,
    doubleDuration,
    applyImmunity,
    healerFeats
}) {
    const tier = DC_TIERS.find(t => t.dc === chosenDC) || DC_TIERS[0];
    const isBM = mode === ACTION_MODE.BATTLE_MEDICINE;
    const actionTitle = isBM ? "Battle Medicine" : "Treat Wounds";
    const healerLevel = Number(actor.system?.details?.level?.value ?? actor.level ?? 1);

    const riskyActive = !isBM && useRiskySurgery && !useAssurance;
    const mortalActive = !isBM && useMortalHealing;

    // 1. Risky Surgery deals 1d8 slashing damage BEFORE the check
    if (riskyActive) {
        for (const t of targets) {
            const riskyFlavor = `
                <div class="pf2e chat-card">
                    <header class="card-header flexrow">
                        <img src="${TREAT_WOUNDS_MACRO_ICON}" width="36" height="36" style="border:none; margin-right:6px;"/>
                        <h3>Risky Surgery — Initial Damage</h3>
                    </header>
                    <div class="card-content">
                        <p style="margin: 2px 0; font-size: 0.9em;"><strong>${escapeHtml(actor.name)}</strong> performs Risky Surgery on <strong>${escapeHtml(t.name)}</strong> (+2 circumstance bonus to Treat Wounds; Success becomes Critical Success).</p>
                    </div>
                </div>
            `;
            await postMedicineDamageRoll({
                actor,
                token,
                targetToken: t,
                formula: "1d8",
                damageType: "slashing",
                flavorHtml: riskyFlavor
            });
        }
    }

    // 2. Roll skill check (or compute Assurance total)
    let degree = DEGREE.FAILURE;
    let rollTotal = 0;

    if (useAssurance) {
        rollTotal = getAssuranceTotal(actor, skillKey);
        degree = calculateDegreeOfSuccess(rollTotal, chosenDC, null);
    } else {
        const skill = getSkillObject(actor, skillKey);
        if (!skill || typeof skill.roll !== "function") {
            return ui.notifications.warn(`Could not find rollable skill "${skillKey}" on ${actor.name}.`);
        }

        const modifiers = [];
        if (riskyActive && game.pf2e?.Modifier) {
            modifiers.push(new game.pf2e.Modifier({
                slug: "risky-surgery",
                label: "Risky Surgery",
                modifier: 2,
                type: "circumstance"
            }));
        }

        const rollPromise = captureNextSkillRoll(actor.id, skillKey);
        await skill.roll({
            dc: { value: chosenDC },
            extraRollOptions: [`action:${mode}`],
            modifiers
        });
        const rollMsg = await rollPromise;

        rollTotal = rollMsg?.rolls?.[0]?.total ?? 0;
        const dieResult = rollMsg?.rolls?.[0]?.dice?.find(d => d.faces === 20)?.results?.[0]?.result ?? null;
        degree = rollMsg?.flags?.pf2e?.context?.outcome ?? calculateDegreeOfSuccess(rollTotal, chosenDC, dieResult);
    }

    // Upgrade Success -> Critical Success for Risky Surgery or Mortal Healing
    let upgradedNote = "";
    if (degree === DEGREE.SUCCESS && (riskyActive || mortalActive)) {
        degree = DEGREE.CRITICAL_SUCCESS;
        upgradedNote = riskyActive ? " (Upgraded by Risky Surgery)" : " (Upgraded by Mortal Healing)";
    }

    const degreeLabels = {
        [DEGREE.CRITICAL_SUCCESS]: { label: "Critical Success", color: "#1b5e20" },
        [DEGREE.SUCCESS]: { label: "Success", color: "#2e7d32" },
        [DEGREE.FAILURE]: { label: "Failure", color: "#b75300" },
        [DEGREE.CRITICAL_FAILURE]: { label: "Critical Failure", color: "#b71c1c" }
    };
    const outcomeInfo = degreeLabels[degree] || degreeLabels[DEGREE.FAILURE];
    const checkSummary = useAssurance
        ? `Assurance (${skillKey}): <strong>${rollTotal}</strong> vs DC ${chosenDC}`
        : `Check Result: <strong>${rollTotal}</strong> vs DC ${chosenDC}`;

    // 3. Post healing / damage card per target and apply immunity
    for (const targetToken of targets) {
        const targetActor = targetToken.actor;
        if (!targetActor) continue;

        const baseHeader = `
            <div class="pf2e chat-card">
                <header class="card-header flexrow">
                    <img src="${TREAT_WOUNDS_MACRO_ICON}" width="36" height="36" style="border:none; margin-right:6px;"/>
                    <h3>${actionTitle}</h3>
                </header>
                <div class="card-content">
                    <p style="margin: 2px 0; font-size: 0.9em;">
                        <strong>${escapeHtml(actor.name)}</strong> treats <strong>${escapeHtml(targetToken.name)}</strong>
                    </p>
                    <div style="margin: 4px 0; padding: 4px 8px; background: rgba(0,0,0,0.03); border-left: 3px solid ${outcomeInfo.color}; font-size: 0.85em;">
                        <strong style="color: ${outcomeInfo.color};">${outcomeInfo.label}${escapeHtml(upgradedNote)}</strong><br>
                        ${checkSummary}
                    </div>
                </div>
            </div>
        `;

        if (degree === DEGREE.CRITICAL_SUCCESS || degree === DEGREE.SUCCESS) {
            const healFormula = buildHealingFormula({
                degree,
                tier,
                mode,
                doubleDuration,
                healerLevel,
                healerFeats,
                targetActor
            });
            await postMedicineDamageRoll({
                actor,
                token,
                targetToken,
                formula: healFormula,
                damageType: "healing",
                flavorHtml: baseHeader
            });
        } else if (degree === DEGREE.CRITICAL_FAILURE) {
            await postMedicineDamageRoll({
                actor,
                token,
                targetToken,
                formula: "1d8",
                damageType: "untyped",
                flavorHtml: baseHeader
            });
        } else {
            await ChatMessage.create({
                user: game.user.id,
                speaker: ChatMessage.getSpeaker({ actor, token }),
                content: `${baseHeader}<p style="font-size: 0.85em; font-style: italic; color: #555; margin-top: 4px;">No Hit Points restored.</p>`
            });
        }

        if (applyImmunity) {
            const immunityData = await buildImmunityEffectData(actor, targetActor, mode, healerFeats);
            if (game.user.isGM || targetActor.isOwner) {
                await applyMedicineImmunityAsGM(targetActor.uuid, immunityData);
            } else if (game.pf2eAwesomePlayerMacros?.applyMedicineImmunity) {
                await game.pf2eAwesomePlayerMacros.applyMedicineImmunity(targetActor.uuid, immunityData);
            }
        }
    }
}

/**
 * Main macro entry point for Treat Wounds & Battle Medicine.
 */
export async function executeTreatWoundsOrBattleMedicine() {
    const resolved = resolveHealer();
    if (!resolved) return;
    const { actor, token } = resolved;

    const rawTargets = Array.from(game.user.targets ?? []).filter(t => t?.actor);
    const targets = rawTargets.length > 0 ? rawTargets : (token ? [token] : []);
    if (targets.length === 0) {
        return ui.notifications.info("Please target a creature (or select a token on the canvas) to heal.");
    }

    const healerFeats = {
        battleMedicine: actorHasFeat(actor, FEAT_SLUGS.BATTLE_MEDICINE, "Battle Medicine"),
        medicDedication: actorHasFeat(actor, FEAT_SLUGS.MEDIC_DEDICATION, "Medic Dedication"),
        riskySurgery: actorHasFeat(actor, FEAT_SLUGS.RISKY_SURGERY, "Risky Surgery"),
        naturalMedicine: actorHasFeat(actor, FEAT_SLUGS.NATURAL_MEDICINE, "Natural Medicine"),
        forensicMedicine: actorHasFeat(actor, FEAT_SLUGS.FORENSIC_MEDICINE, "Forensic Medicine"),
        mortalHealing: actorHasFeat(actor, FEAT_SLUGS.MORTAL_HEALING, "Mortal Healing"),
        wardMedic: actorHasFeat(actor, FEAT_SLUGS.WARD_MEDIC, "Ward Medic"),
        continualRecovery: actorHasFeat(actor, FEAT_SLUGS.CONTINUAL_RECOVERY, "Continual Recovery"),
        chirurgeon: actorHasFeat(actor, FEAT_SLUGS.CHIRURGEON, "Chirurgeon")
    };

    const availableSkills = [{ key: "medicine", label: "Medicine" }];
    if (healerFeats.chirurgeon) availableSkills.push({ key: "crafting", label: "Crafting (Chirurgeon)" });
    if (healerFeats.naturalMedicine) availableSkills.push({ key: "nature", label: "Nature (Natural Medicine)" });

    const defaultMode = (game.combat?.started && healerFeats.battleMedicine)
        ? ACTION_MODE.BATTLE_MEDICINE
        : ACTION_MODE.TREAT_WOUNDS;

    const defaultSkillKey = availableSkills.reduce((best, cur) =>
        getSkillModifier(actor, cur.key) > getSkillModifier(actor, best.key) ? cur : best
    , availableSkills[0]).key;

    const getDefaultDCForSkill = (skillKey) => {
        const rank = getSkillRank(actor, skillKey);
        const eligible = DC_TIERS.filter(t => rank >= t.minRank);
        return eligible.length > 0 ? eligible[eligible.length - 1].dc : 15;
    };

    const skillOptionsHtml = availableSkills.map(s => {
        const mod = getSkillModifier(actor, s.key);
        const sign = mod >= 0 ? "+" : "";
        const sel = s.key === defaultSkillKey ? "selected" : "";
        return `<option value="${s.key}" ${sel}>${escapeHtml(s.label)} (${sign}${mod})</option>`;
    }).join("");

    const defaultDC = getDefaultDCForSkill(defaultSkillKey);
    const dcOptionsHtml = DC_TIERS.map(t =>
        `<option value="${t.dc}" ${t.dc === defaultDC ? "selected" : ""}>${escapeHtml(t.label)}</option>`
    ).join("");

    const targetNamesHtml = targets.map(t =>
        `<span style="display: inline-block; padding: 1px 6px; margin: 2px 4px 2px 0; background: rgba(0,0,0,0.06); border-radius: 3px; font-size: 0.85em;">${escapeHtml(t.name)}${t.actor.id === actor.id ? " (Self)" : ""}</span>`
    ).join("");

    const passiveNotes = [];
    if (healerFeats.medicDedication) passiveNotes.push("Medic Dedication (+5/+10/+15 HP at DC 20/30/40)");
    if (healerFeats.forensicMedicine) passiveNotes.push("Forensic Medicine (+Level HP & 1 hr Battle Medicine immunity)");
    if (healerFeats.continualRecovery) passiveNotes.push("Continual Recovery (10 min Treat Wounds immunity)");
    if (healerFeats.wardMedic) passiveNotes.push("Ward Medic (Multi-target Treat Wounds)");
    const passiveHtml = passiveNotes.length > 0
        ? `<div style="margin-bottom: 8px; padding: 5px 8px; background: rgba(25, 118, 210, 0.06); border-left: 3px solid #1976d2; border-radius: 3px; font-size: 0.8em; color: #333;">
               <strong>Detected Feats:</strong> ${escapeHtml(passiveNotes.join(" • "))}
           </div>`
        : "";

    const dialogContent = `
        <div style="font-family: 'Signika', sans-serif; display: flex; flex-direction: column; gap: 8px;">
            <div style="font-size: 0.88em;">
                <strong>Healer:</strong> ${escapeHtml(actor.name)} &nbsp;|&nbsp;
                <strong>Target${targets.length > 1 ? "s" : ""}:</strong> ${targetNamesHtml}
            </div>

            <div id="tw-mode-warning" style="display: none; padding: 5px 8px; background: rgba(245, 124, 0, 0.1); border-left: 3px solid #f57c00; border-radius: 3px; font-size: 0.85em; color: #b75300;"></div>
            <div id="tw-immunity-warning" style="display: none; padding: 5px 8px; background: rgba(198, 40, 40, 0.1); border-left: 3px solid #c62828; border-radius: 3px; font-size: 0.85em; color: #b71c1c;"></div>

            ${passiveHtml}

            <div style="display: flex; gap: 8px;">
                <div style="flex: 1;">
                    <label style="font-weight: bold; display: block; margin-bottom: 3px;">Action:</label>
                    <select id="tw-mode" style="width: 100%; padding: 4px; border-radius: 4px; border: 1px solid #aaa;">
                        <option value="${ACTION_MODE.TREAT_WOUNDS}" ${defaultMode === ACTION_MODE.TREAT_WOUNDS ? "selected" : ""}>Treat Wounds (10 min)</option>
                        <option value="${ACTION_MODE.BATTLE_MEDICINE}" ${defaultMode === ACTION_MODE.BATTLE_MEDICINE ? "selected" : ""}>Battle Medicine (1 Action)</option>
                    </select>
                </div>
                <div style="flex: 1;">
                    <label style="font-weight: bold; display: block; margin-bottom: 3px;">Skill:</label>
                    <select id="tw-skill" style="width: 100%; padding: 4px; border-radius: 4px; border: 1px solid #aaa;">
                        ${skillOptionsHtml}
                    </select>
                </div>
            </div>

            <div>
                <label style="font-weight: bold; display: block; margin-bottom: 3px;">Target DC:</label>
                <select id="tw-dc" style="width: 100%; padding: 4px; border-radius: 4px; border: 1px solid #aaa;">
                    ${dcOptionsHtml}
                </select>
            </div>

            <div style="display: flex; flex-direction: column; gap: 4px; padding: 6px 8px; background: rgba(0,0,0,0.03); border-radius: 4px; font-size: 0.88em;">
                <label id="tw-assurance-row" style="display: none; align-items: center; gap: 6px; cursor: pointer;">
                    <input type="checkbox" id="tw-assurance" style="margin: 0;" />
                    <span id="tw-assurance-label">Use Assurance</span>
                </label>
                <label id="tw-risky-row" style="display: ${healerFeats.riskySurgery ? "flex" : "none"}; align-items: center; gap: 6px; cursor: pointer;">
                    <input type="checkbox" id="tw-risky-surgery" style="margin: 0;" />
                    <span>Risky Surgery (1d8 slashing, +2 circumstance, Success -> Crit Success)</span>
                </label>
                <label id="tw-mortal-row" style="display: ${healerFeats.mortalHealing ? "flex" : "none"}; align-items: center; gap: 6px; cursor: pointer;">
                    <input type="checkbox" id="tw-mortal-healing" style="margin: 0;" />
                    <span>Mortal Healing (Success -> Crit Success if no divine healing)</span>
                </label>
                <label id="tw-double-row" style="display: flex; align-items: center; gap: 6px; cursor: pointer;">
                    <input type="checkbox" id="tw-double-duration" style="margin: 0;" />
                    <span>Treat for 1 Hour (Double Hit Points restored)</span>
                </label>
                <label style="display: flex; align-items: center; gap: 6px; cursor: pointer;">
                    <input type="checkbox" id="tw-apply-immunity" checked style="margin: 0;" />
                    <span>Apply immunity effect to target(s)</span>
                </label>
            </div>
        </div>
    `;

    new Dialog({
        title: TREAT_WOUNDS_MACRO_NAME,
        content: dialogContent,
        buttons: {
            cancel: { label: "Cancel" },
            roll: {
                label: "Roll Check",
                callback: async (html) => {
                    const mode = html.find("#tw-mode").val();
                    const skillKey = html.find("#tw-skill").val() || "medicine";
                    const chosenDC = parseInt(html.find("#tw-dc").val(), 10) || 15;
                    const useAssurance = html.find("#tw-assurance").is(":visible") && html.find("#tw-assurance").is(":checked");
                    const useRiskySurgery = html.find("#tw-risky-surgery").is(":visible") && html.find("#tw-risky-surgery").is(":checked");
                    const useMortalHealing = html.find("#tw-mortal-healing").is(":visible") && html.find("#tw-mortal-healing").is(":checked");
                    const doubleDuration = html.find("#tw-double-duration").is(":visible") && html.find("#tw-double-duration").is(":checked");
                    const applyImmunity = html.find("#tw-apply-immunity").is(":checked");

                    await runMedicineAction({
                        actor,
                        token,
                        targets,
                        mode,
                        skillKey,
                        chosenDC,
                        useAssurance,
                        useRiskySurgery,
                        useMortalHealing,
                        doubleDuration,
                        applyImmunity,
                        healerFeats
                    });
                }
            }
        },
        default: "roll",
        render: (html) => {
            const refreshUi = () => {
                const mode = html.find("#tw-mode").val();
                const skillKey = html.find("#tw-skill").val() || "medicine";
                const isBM = mode === ACTION_MODE.BATTLE_MEDICINE;

                // Treat Wounds only options
                html.find("#tw-double-row").toggle(!isBM);
                html.find("#tw-risky-row").toggle(!isBM && healerFeats.riskySurgery);
                html.find("#tw-mortal-row").toggle(!isBM && healerFeats.mortalHealing);

                // Assurance availability for currently chosen skill
                const canAssure = hasAssuranceForSkill(actor, skillKey);
                html.find("#tw-assurance-row").toggle(canAssure);
                if (canAssure) {
                    const total = getAssuranceTotal(actor, skillKey);
                    html.find("#tw-assurance-label").text(`Use Assurance (Automatic ${total})`);
                } else {
                    html.find("#tw-assurance").prop("checked", false);
                }

                // Mode reminders (inline, non-blocking)
                const modeWarnings = [];
                if (isBM && !healerFeats.battleMedicine) {
                    modeWarnings.push(`${actor.name} does not appear to have the Battle Medicine feat.`);
                }
                if (isBM && skillKey === "nature") {
                    modeWarnings.push("Natural Medicine normally applies to Treat Wounds, not Battle Medicine.");
                }
                if (isBM && targets.length > 1) {
                    modeWarnings.push("Battle Medicine targets a single creature.");
                }
                if (modeWarnings.length > 0) {
                    html.find("#tw-mode-warning").html(`<strong>Note:</strong> ${escapeHtml(modeWarnings.join(" "))}`).show();
                } else {
                    html.find("#tw-mode-warning").hide();
                }

                // Immunity reminders (inline, non-blocking)
                const immuneNames = targets
                    .filter(t => targetHasImmunity(t.actor, actor, mode))
                    .map(t => t.name);
                if (immuneNames.length > 0) {
                    const medicBypass = isBM && healerFeats.medicDedication
                        ? " (Medic Dedication allows bypassing Battle Medicine immunity once per day / hour at Master.)"
                        : "";
                    const immLabel = isBM ? `Battle Medicine from ${actor.name}` : "Treat Wounds";
                    html.find("#tw-immunity-warning")
                        .html(`<strong>Immunity Alert:</strong> ${escapeHtml(immuneNames.join(", "))} currently appears immune to ${escapeHtml(immLabel)}.${escapeHtml(medicBypass)}`)
                        .show();
                } else {
                    html.find("#tw-immunity-warning").hide();
                }
            };

            html.find("#tw-mode").on("change", refreshUi);
            html.find("#tw-skill").on("change", () => {
                const skillKey = html.find("#tw-skill").val() || "medicine";
                html.find("#tw-dc").val(String(getDefaultDCForSkill(skillKey)));
                refreshUi();
            });
            refreshUi();
        }
    }, { width: 480 }).render(true);
}
