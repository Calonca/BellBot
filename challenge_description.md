# Apertus Identity Check – Can a Robot Verify Its Guest?

| | |
|---|---|
| **Sector / Domain** | Hospitality · Robotics · Digital Identity |
| **AI Model** | Apertus v1.5 (8B or 70B) |
| **Repository Template** | <https://github.com/HackApertus/basel-helbling> |

---

## 1. Challenge Overview

### Summary

Build a privacy-first prototype that verifies a hotel guest's identity, for example before reactivating a room key. Show how far Apertus can carry the identity check and which complementary technologies are needed for a robust end-to-end solution.

### Context and Background

Imagine returning to your hotel after dinner and finding that your room key no longer works. It is late, and no night concierge is available.

A digital concierge, however, is available around the clock.

An intelligent service robot, such as Helbling's AI-based concierge robot, could assist guests in situations like this, for example by reactivating a room key. Before granting access, however, it must first verify that the person requesting entry is the registered guest.

> **Scope note:** In this hackathon, the robot serves only as the application context. Participants will develop a **standalone prototype for secure guest identity verification**. Integration with or development of the robot itself is out of scope.

### Problem Description

Concierge robots can already communicate naturally with guests and provide information, but services requiring trusted identity verification remain limited.

Tasks such as reactivating room keys, checking in guests or accessing personalised services require reliable verification that a person is who they claim to be. Without this, such services still depend on human staff or external processes.

The challenge is to explore a **privacy-first identity verification approach** for a robotic concierge scenario, balancing usability, reliability and data privacy while assessing where AI models such as Apertus can contribute and where additional technologies are needed.

### Main Objective

Participants should develop a privacy-first identity verification concept that makes effective use of Apertus' current capabilities. The solution should:

1. **Demonstrate** how Apertus can contribute to the identity check.
2. **Identify** where the model reaches its limits.
3. **Define** which complementary technical approaches are needed to achieve a robust end-to-end solution.

---

## 2. Resources, Tools & Support

### Datasets

No fixed dataset is required. Teams are free to choose the data, formats and preprocessing best suited to their identity verification approach.

Inputs may include:

- Synthetic identity documents
- Camera or selfie images
- Extracted text
- Structured document data
- Other derived information

For development and testing, participants can optionally use a web application to generate synthetic IDs with fictitious data, avoiding the need for real personal information.

### Available APIs & Services

Participants will receive access to:

- **Apertus 1.5** or an appropriate Apertus inference endpoint.
- **Synthetic identity document generation service**, which can be used to create realistic but entirely fictional identity documents for testing and development purposes. No genuine identity documents are involved. **Use of this service is entirely optional.** Teams may choose an approach that does not rely on identity documents at all.

### Supporting Materials

Participants will be provided with the relevant challenge documentation, including a description of the use case, available data and interfaces, and technical requirements.

---

## 3. Technical Preferences

| Topic | Preference |
|---|---|
| **Programming languages / frameworks** | No restriction |
| **Platforms** | Cloud platforms and local development environments may both be used. The final setup must comply with the challenge's data security, privacy and deployment requirements. |
| **AI models** | Apertus 1.5 8B or 70B |
| **Model source** | Apertus v1.5 (8B or 70B) from Hugging Face ([huggingface.co/swiss-ai](https://huggingface.co/swiss-ai)), accessed via the CSCS / Keera Gateway |

Check the specific model requirements here:
<https://hackapertus.notion.site/zurich-challenges-model-requirements>

---

## 4. Outputs & Evaluation

### Expected Outputs

| Deliverable | Details |
|---|---|
| **Working prototype** | A working Identity Check prototype. |
| **Public Git repository** | Source code and test results, including the tested artefacts, based on the template: <https://github.com/HackApertus/basel-helbling> |
| **Technical report** (max. 6 pages, PDF) | Architecture and data flow showing that no data leaves the on-premises environment; the guardrail and context-restriction patterns used; a list of every model used (development and runtime) with version, role and a description of limitations. |
| **Demo video** (max. 2 min) | Short demonstration of the prototype. |
| **Pitch deck** (max. 10 slides, PDF) | Presentation of the solution. |

### Success Criteria

- **Reliable identity verification:** The solution reliably distinguishes valid identity matches from invalid or mismatched cases and performs consistently under varying conditions, with a low rate of false positives and false negatives.
- **Privacy-first design:** The solution minimises the collection, storage and transmission of personal data and avoids unnecessary exposure of sensitive information.

### Minimum Requirements for Evaluation

To be considered a viable solution, the prototype must:

- demonstrate reliable and robust identity verification; **and**
- comply with the defined privacy requirements.

### Evaluation Criteria

- **Innovation:** Originality of the proposed approach and how creatively the team addresses identity verification.
- **Use of Apertus:** How meaningfully Apertus is integrated into the identity verification workflow and how clearly its strengths and limitations are demonstrated.

---

## 5. Ethics & Compliance

### Ethical Guidelines

Participants are expected to design their solutions according to responsible AI principles, with particular attention to privacy, transparency and appropriate use.

### Legal & Compliance Requirements

Participants that use identity documents must use **synthetic identity documents created exclusively for testing purposes**. Test documents must:

- contain fictitious data;
- be clearly marked as non-valid; and
- not be designed or used to impersonate genuine government-issued identity documents.
