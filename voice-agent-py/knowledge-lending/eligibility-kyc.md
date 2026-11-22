# Eligibility and KYC for the Lendara personal loan (demo product)

## Aadhaar e-KYC
Aadhaar e-KYC is used only to verify identity and to fetch the name, date of birth and address UIDAI holds on file. The Aadhaar number itself is masked on screen and never stored in full; only the verified name, date of birth and address are used to fill the application.
Source: Lendara demo product terms; RBI KYC Master Direction permits Aadhaar-based e-KYC for regulated lenders, subject to masking the Aadhaar number.

## PAN
PAN is mandatory for any loan. It is used for the credit-bureau (CIBIL and other bureaus) check before sanction and for tax reporting on interest paid or charges levied. A loan cannot be sanctioned without a valid PAN.
Source: Income-tax rules requiring PAN for specified financial transactions; RBI KYC Master Direction.

## Income proof and employer details
A salary slip (or other income proof such as Form 16 or bank statements for the self-employed) is read to confirm gross monthly or annual income and the employer's name, both used for loan eligibility. The lender uses income to judge loan-to-income ratio and repayment capacity; there is no single official formula, and it varies by lender.
Source: Lendara demo product terms; standard retail-lending underwriting practice.

## Address
The complete address, confirmed from the Aadhaar e-KYC or another identity document, is used for correspondence and as part of KYC. It does not itself decide eligibility, unlike income and credit history.
Source: RBI KYC Master Direction.

## What this demo does not check
This form does not ask about health, medical history or insurance-style underwriting: eligibility here depends on income, employment, credit history and existing debt obligations, not on health declarations. Never answer a lending-eligibility question as if it were a medical or insurance underwriting question.
Source: Lendara demo product terms.

## Why PAN and Aadhaar cannot be typed to the assistant aloud
The assistant never sees or fills the Aadhaar, PAN or mobile fields: these stay in the browser and are masked on screen unless the customer is actively typing in that box. The customer types these themselves or scans a sample document; saying the numbers aloud would not fill them and should never be requested.
Source: Lendara app behaviour (not a regulation).
